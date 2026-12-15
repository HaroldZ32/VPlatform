import type {
  DiagSeverity,
  EvaluatedDiagnostic,
  RootCauseCluster,
  WaiverEntry,
} from '@vplatform/contracts';
import type { HierarchyTreeNodeView } from './hierarchyModel.js';
import type { RcaFoldedRow } from './rcaModel.js';
import type { DiagnosticFilterState, VirtualWindow } from './virtualTable.js';

export interface FindingsPanelRenderModel {
  readonly filter: DiagnosticFilterState;
  readonly providers: ReadonlyArray<{ readonly id: string; readonly displayName: string }>;
  readonly scrollTop?: number;
  readonly viewportHeight?: number;
  readonly window: VirtualWindow;
  readonly visibleRows: ReadonlyArray<{
    readonly index: number;
    readonly item: EvaluatedDiagnostic | undefined;
    readonly rca?: RcaFoldedRow;
  }>;
  readonly clusters: ReadonlyArray<RootCauseCluster>;
  readonly hiddenDerivedCount?: number;
  readonly quickWaiveTarget?: EvaluatedDiagnostic;
  readonly statusMessage?: string;
  readonly selected?: EvaluatedDiagnostic;
  canWaive?(item: EvaluatedDiagnostic): boolean;
  canInspect?(item: EvaluatedDiagnostic): boolean;
}

export interface FindingsPanelCallbacks {
  onFilterChange(patch: Partial<DiagnosticFilterState>): void;
  onScroll(scrollTop: number): void;
  onViewportResize?(height: number): void;
  onToggleCluster?(clusterId: string, providerId?: string): void;
  onCollapseAllClusters?(): void;
  onExpandAllClusters?(): void;
  onJumpToFinding(item: EvaluatedDiagnostic): void;
  onJumpUpstream(item: EvaluatedDiagnostic): void;
  onInspectCone(item: EvaluatedDiagnostic): void;
  onRequestQuickWaive(item: EvaluatedDiagnostic | undefined): void;
  onSubmitQuickWaive(entry: WaiverEntry, providerId?: string): void;
  onExportSarif(): void;
  onRefresh(): void;
  onRowContextMenu?(
    pos: { readonly x: number; readonly y: number },
    item: EvaluatedDiagnostic,
  ): void;
}

interface RecycledFindingRow {
  readonly root: HTMLElement;
  readonly rcaBtn: HTMLButtonElement;
  readonly sevSpan: HTMLElement;
  readonly tierSpan: HTMLElement;
  readonly ruleSpan: HTMLElement;
  readonly hierSpan: HTMLElement;
  readonly locSpan: HTMLElement;
  readonly msgSpan: HTMLElement;
  readonly provSpan: HTMLElement;
  readonly upstreamBtn: HTMLButtonElement;
  readonly waiveBtn: HTMLButtonElement;
  readonly coneBtn: HTMLButtonElement;
  item?: EvaluatedDiagnostic;
  clusterId?: string;
}

interface FindingsDomScaffold {
  readonly root: HTMLElement;
  readonly summaryEl: HTMLElement;
  readonly fileBtn: HTMLButtonElement;
  readonly header: HTMLElement;
  readonly providerSelect: HTMLSelectElement;
  readonly severitySelect: HTMLSelectElement;
  readonly ruleInput: HTMLInputElement;
  readonly hierInput: HTMLInputElement;
  readonly waivedCheckbox: HTMLInputElement;
  readonly clusterCheckbox: HTMLInputElement;
  readonly clusterBar: HTMLElement;
  readonly quickWaiveSlot: HTMLElement;
  readonly scrollEl: HTMLElement;
  readonly spacerEl: HTMLElement;
  readonly rowsLayer: HTMLElement;
  readonly emptyEl: HTMLElement;
  readonly rowPool: RecycledFindingRow[];
  readonly resizeObserver?: { disconnect(): void };
  quickWaiveId?: string;
  callbacks: FindingsPanelCallbacks;
}

const findingsScaffolds = new WeakMap<HTMLElement, FindingsDomScaffold>();

/**
 * Returns the actual rendered inner scroll-viewport height when mounted in a browser/Micro-Client DOM.
 */
export function getFindingsViewportHeight(container: HTMLElement | undefined): number | undefined {
  if (!container) return undefined;
  const s = findingsScaffolds.get(container);
  if (!s) return undefined;
  const h = s.scrollEl.clientHeight;
  return typeof h === 'number' && h > 0 ? h : undefined;
}

/**
 * Disconnects any active ResizeObserver attached to a Findings panel scaffold on unmount.
 */
export function disposeFindingsScaffold(container: HTMLElement | undefined): void {
  if (!container) return;
  const s = findingsScaffolds.get(container);
  s?.resizeObserver?.disconnect();
  findingsScaffolds.delete(container);
}

function createRecycledRow(scaffold: FindingsDomScaffold): RecycledFindingRow {
  const root = document.createElement('div');
  root.className = 'vp-ci-row';
  root.tabIndex = 0;

  const rcaBtn = document.createElement('button');
  rcaBtn.type = 'button';
  rcaBtn.className = 'vp-ci-rca-toggle';
  rcaBtn.style.display = 'none';

  const sevSpan = document.createElement('span');
  sevSpan.className = 'vp-ci-sev';
  const tierSpan = document.createElement('span');
  tierSpan.className = 'vp-ci-tier';
  const ruleSpan = document.createElement('span');
  ruleSpan.className = 'vp-ci-rule';
  const hierSpan = document.createElement('span');
  hierSpan.className = 'vp-ci-hier';
  const locSpan = document.createElement('span');
  locSpan.className = 'vp-ci-loc';
  const msgSpan = document.createElement('span');
  msgSpan.className = 'vp-ci-msg';
  const provSpan = document.createElement('span');
  provSpan.className = 'vp-ci-prov';

  const actions = document.createElement('span');
  actions.className = 'vp-ci-actions';
  const upstreamBtn = document.createElement('button');
  upstreamBtn.textContent = 'Upstream';
  const waiveBtn = document.createElement('button');
  waiveBtn.textContent = 'Waive';
  const coneBtn = document.createElement('button');
  coneBtn.textContent = 'Cone';
  actions.append(upstreamBtn, waiveBtn, coneBtn);

  const ruleCell = document.createElement('span');
  ruleCell.className = 'vp-ci-rule-cell';
  ruleCell.append(rcaBtn, ruleSpan);
  root.append(sevSpan, ruleCell, msgSpan, hierSpan, locSpan, tierSpan, provSpan, actions);

  const rec: RecycledFindingRow = {
    root,
    rcaBtn,
    sevSpan,
    tierSpan,
    ruleSpan,
    hierSpan,
    locSpan,
    msgSpan,
    provSpan,
    upstreamBtn,
    waiveBtn,
    coneBtn,
  };

  rcaBtn.addEventListener('click', (ev) => {
    ev.stopPropagation?.();
    if (rec.clusterId) scaffold.callbacks.onToggleCluster?.(rec.clusterId, rec.item?.providerId);
  });
  root.addEventListener('click', () => {
    if (rec.item) scaffold.callbacks.onJumpToFinding(rec.item);
  });
  root.addEventListener('keydown', ev => {
    if (ev.target === root && ev.key === 'Enter' && rec.item) scaffold.callbacks.onJumpToFinding(rec.item);
  });
  root.addEventListener('contextmenu', (ev) => {
    if (!rec.item || !scaffold.callbacks.onRowContextMenu) return;
    ev.preventDefault();
    ev.stopPropagation();
    scaffold.callbacks.onRowContextMenu({ x: ev.clientX, y: ev.clientY }, rec.item);
  });
  upstreamBtn.addEventListener('click', (ev) => {
    ev.stopPropagation?.();
    if (rec.item) scaffold.callbacks.onJumpUpstream(rec.item);
  });
  waiveBtn.addEventListener('click', (ev) => {
    ev.stopPropagation?.();
    if (rec.item) scaffold.callbacks.onRequestQuickWaive(rec.item);
  });
  coneBtn.addEventListener('click', (ev) => {
    ev.stopPropagation?.();
    if (rec.item) scaffold.callbacks.onInspectCone(rec.item);
  });

  return rec;
}

function ensureFindingsScaffold(
  container: HTMLElement,
  callbacks: FindingsPanelCallbacks,
): FindingsDomScaffold {
  const existing = findingsScaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.callbacks = callbacks;
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-ci-findings';
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.height = '100%';
  root.style.minHeight = '0';
  root.style.overflow = 'hidden';

  const toolbar = document.createElement('div');
  toolbar.className = 'vp-ci-toolbar';
  toolbar.style.flex = '0 0 auto';

  const summaryEl = document.createElement('span');
  summaryEl.className = 'vp-ci-summary';

  const providerSelect = document.createElement('select');
  providerSelect.className = 'vp-ci-provider-select';

  const severitySelect = document.createElement('select');
  severitySelect.className = 'vp-ci-severity-select';
  for (const sev of ['All', 'Error', 'Warning', 'Info', 'Hint'] as const) {
    const opt = document.createElement('option');
    opt.value = sev;
    opt.textContent = sev;
    severitySelect.append(opt);
  }

  const ruleInput = document.createElement('input');
  ruleInput.placeholder = 'Rule ID';
  const hierInput = document.createElement('input');
  hierInput.placeholder = 'Hierarchy prefix';

  const waivedLabel = document.createElement('label');
  const waivedCheckbox = document.createElement('input');
  waivedCheckbox.type = 'checkbox';
  const waivedText = document.createElement('span');
  waivedText.textContent = ' Waived';
  waivedLabel.append(waivedCheckbox, waivedText);

  const clusterLabel = document.createElement('label');
  const clusterCheckbox = document.createElement('input');
  clusterCheckbox.type = 'checkbox';
  const clusterText = document.createElement('span');
  clusterText.textContent = ' RCA';
  clusterLabel.append(clusterCheckbox, clusterText);

  const sarifBtn = document.createElement('button');
  sarifBtn.textContent = 'Export SARIF';
  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = 'Refresh';

  toolbar.append(
    summaryEl,
    providerSelect,
    severitySelect,
    ruleInput,
    hierInput,
    waivedLabel,
    clusterLabel,
    sarifBtn,
    refreshBtn,
  );

  const fileBtn = document.createElement('button');
  fileBtn.className = 'vp-ci-file-scope';
  fileBtn.addEventListener('click', () => scaffold.callbacks.onFilterChange({ file: '' }));
  toolbar.append(fileBtn);
  const header = document.createElement('div');
  header.className = 'vp-ci-columns';
  for (const [text, cls] of [
    ['Severity', 'sev'], ['Rule', 'rule-cell'], ['Message', 'msg'], ['Object', 'hier'],
    ['Location', 'loc'], ['Tier', 'tier'], ['Provider', 'prov'], ['Actions', 'actions'],
  ] as const) {
    const label = document.createElement('span');
    label.className = 'vp-ci-' + cls;
    label.textContent = text;
    header.append(label);
  }

  const clusterBar = document.createElement('div');
  clusterBar.className = 'vp-ci-clusters';
  clusterBar.style.flex = '0 0 auto';

  const quickWaiveSlot = document.createElement('div');
  quickWaiveSlot.className = 'vp-ci-quick-waive-slot';
  quickWaiveSlot.style.flex = '0 0 auto';

  const emptyEl = document.createElement('p');
  emptyEl.className = 'vp-ci-empty';
  emptyEl.textContent = 'No diagnostics matching current filter (or no diagnostic provider active).';

  const scrollEl = document.createElement('div');
  scrollEl.className = 'vp-ci-viewport';
  scrollEl.style.flex = '1 1 0';
  scrollEl.style.minHeight = '0';
  scrollEl.style.maxHeight = '100%';
  scrollEl.style.overflowY = 'auto';
  scrollEl.style.position = 'relative';

  const spacerEl = document.createElement('div');
  spacerEl.className = 'vp-ci-spacer';
  spacerEl.style.position = 'relative';

  const rowsLayer = document.createElement('div');
  rowsLayer.className = 'vp-ci-rows-layer';
  rowsLayer.style.position = 'absolute';
  rowsLayer.style.top = '0';
  rowsLayer.style.left = '0';
  rowsLayer.style.right = '0';

  spacerEl.append(rowsLayer);
  scrollEl.append(spacerEl);
  root.append(toolbar, clusterBar, quickWaiveSlot, header, emptyEl, scrollEl);
  container.append(root);

  let resizeObserver: { disconnect(): void } | undefined;
  const scaffold: FindingsDomScaffold = {
    root,
    fileBtn,
    header,
    summaryEl,
    providerSelect,
    severitySelect,
    ruleInput,
    hierInput,
    waivedCheckbox,
    clusterCheckbox,
    clusterBar,
    quickWaiveSlot,
    scrollEl,
    spacerEl,
    rowsLayer,
    emptyEl,
    rowPool: [],
    get resizeObserver() {
      return resizeObserver;
    },
    callbacks,
  };

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      const h = scrollEl.clientHeight;
      if (h > 0) scaffold.callbacks.onViewportResize?.(h);
    });
    ro.observe(scrollEl);
    resizeObserver = ro;
  }

  providerSelect.ariaLabel = 'Filter by provider';
  severitySelect.ariaLabel = 'Filter by severity';
  providerSelect.addEventListener('change', () => {
    const val = providerSelect.value;
    scaffold.callbacks.onFilterChange({ providerIds: val ? [val] : undefined, ruleId: '', clusterId: '' });
  });
  severitySelect.addEventListener('change', () => {
    scaffold.callbacks.onFilterChange({
      severity: (severitySelect.value as DiagSeverity | 'All') || 'All',
    });
  });
  ruleInput.addEventListener('input', () => {
    scaffold.callbacks.onFilterChange({ ruleId: ruleInput.value });
  });
  hierInput.addEventListener('input', () => {
    scaffold.callbacks.onFilterChange({ hierPrefix: hierInput.value });
  });
  waivedCheckbox.addEventListener('change', () => {
    scaffold.callbacks.onFilterChange({ includeWaived: waivedCheckbox.checked });
  });
  clusterCheckbox.addEventListener('change', () => {
    scaffold.callbacks.onFilterChange({ groupByCluster: clusterCheckbox.checked, clusterId: '' });
  });
  sarifBtn.addEventListener('click', () => scaffold.callbacks.onExportSarif());
  refreshBtn.addEventListener('click', () => scaffold.callbacks.onRefresh());
  scrollEl.addEventListener('scroll', () => scaffold.callbacks.onScroll(scrollEl.scrollTop));

  findingsScaffolds.set(container, scaffold);
  return scaffold;
}

/**
 * Renders the virtualized Findings table while preserving filter input focus,
 * scroll viewport state, and a bounded pool of recycled row DOM nodes (O(visibleRows) per frame).
 */
export function renderFindingsPanel(
  container: HTMLElement,
  model: FindingsPanelRenderModel,
  callbacks: FindingsPanelCallbacks,
): void {
  const s = ensureFindingsScaffold(container, callbacks);

  const { window: win } = model;
  const foldedSuffix =
    model.filter.groupByCluster && (model.hiddenDerivedCount ?? 0) > 0
      ? ` (${model.hiddenDerivedCount} derived folded)`
      : '';
  const statusSuffix = model.statusMessage ? ` | ${model.statusMessage}` : '';
  s.summaryEl.textContent = `${win.totalCount} Findings${foldedSuffix}${statusSuffix}`;
  s.summaryEl.title = s.summaryEl.textContent;
  const file = model.filter.file;
  s.fileBtn.hidden = !file;
  s.fileBtn.textContent = file ? `${file.split('/').pop()} ×` : '';
  s.fileBtn.title = file ? `Clear file filter: ${file}` : '';
  s.header.hidden = win.totalCount === 0;
  s.emptyEl.textContent = model.statusMessage || (!model.providers.length
    ? 'No diagnostic provider registered. Open a project and check the analysis plugins.'
    : 'No findings in this scope. Check the filters or run analysis in ChipInsight.');

  // Sync provider dropdown options only when list or selection changes.
  const selectedProvider = model.filter.providerIds?.[0] ?? '';
  const desiredProviderKeys = ['', ...model.providers.map((p) => p.id)].join('\0');
  if (s.providerSelect.dataset?.['keys'] !== desiredProviderKeys) {
    s.providerSelect.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = 'All Providers';
    s.providerSelect.append(allOpt);
    for (const p of model.providers) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.displayName;
      s.providerSelect.append(opt);
    }
    if (s.providerSelect.dataset) {
      s.providerSelect.dataset['keys'] = desiredProviderKeys;
    }
  }
  if (s.providerSelect.value !== selectedProvider) {
    s.providerSelect.value = selectedProvider;
  }
  if (s.severitySelect.value !== model.filter.severity) {
    s.severitySelect.value = model.filter.severity;
  }
  if (s.ruleInput.value !== model.filter.ruleId) {
    s.ruleInput.value = model.filter.ruleId;
  }
  if (s.hierInput.value !== model.filter.hierPrefix) {
    s.hierInput.value = model.filter.hierPrefix;
  }
  s.waivedCheckbox.checked = model.filter.includeWaived;
  s.clusterCheckbox.checked = model.filter.groupByCluster;

  // Render RCA cluster folding bar & cluster pills when enabled.
  s.clusterBar.innerHTML = '';
  if (model.filter.groupByCluster) {
    s.clusterBar.style.display = '';
    const foldAllBtn = document.createElement('button');
    foldAllBtn.type = 'button';
    foldAllBtn.className = 'vp-ci-cluster-pill';
    foldAllBtn.textContent = 'Fold All Derived';
    foldAllBtn.addEventListener('click', () => s.callbacks.onCollapseAllClusters?.());
    const expandAllBtn = document.createElement('button');
    expandAllBtn.type = 'button';
    expandAllBtn.className = 'vp-ci-cluster-pill';
    expandAllBtn.textContent = 'Expand All';
    expandAllBtn.addEventListener('click', () => s.callbacks.onExpandAllClusters?.());
    s.clusterBar.append(foldAllBtn, expandAllBtn);

    for (const c of model.clusters) {
      if (model.filter.providerIds?.length && !model.filter.providerIds.includes(c.providerId)) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        model.filter.clusterId === c.cluster_id
          ? 'vp-ci-cluster-pill vp-ci-cluster-active'
          : 'vp-ci-cluster-pill';
      btn.textContent = `[${c.cluster_id}] ${c.summary} (+${c.derived_count})`;
      btn.addEventListener('click', () => {
        const next = model.filter.clusterId === c.cluster_id ? '' : c.cluster_id;
        s.callbacks.onFilterChange({ clusterId: next, providerIds: [c.providerId] });
      });
      s.clusterBar.append(btn);
    }
  } else {
    s.clusterBar.style.display = 'none';
  }

  // Render inline object-level quick-waive form only when target changes.
  const nextQuickId = model.quickWaiveTarget && JSON.stringify([model.quickWaiveTarget.providerId, model.quickWaiveTarget.id]);
  if (s.quickWaiveId !== nextQuickId) {
    s.quickWaiveId = nextQuickId;
    s.quickWaiveSlot.innerHTML = '';
    if (model.quickWaiveTarget) {
      const target = model.quickWaiveTarget;
      const form = document.createElement('form');
      form.className = 'vp-ci-quick-waive-form';
      const title = document.createElement('strong');
      title.textContent = `Waive Object: ${target.rule_id} @ ${target.hier_path}`;
      const authorInput = document.createElement('input');
      authorInput.placeholder = 'Author';
      authorInput.value = 'engineer';
      const reasonInput = document.createElement('input');
      reasonInput.placeholder = 'Justification reason (required)';
      const ticketInput = document.createElement('input');
      ticketInput.placeholder = 'Ticket (optional)';
      const submitBtn = document.createElement('button');
      submitBtn.type = 'submit';
      submitBtn.textContent = 'Add Object Waiver';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => s.callbacks.onRequestQuickWaive(undefined));
      form.append(title, authorInput, reasonInput, ticketInput, submitBtn, cancelBtn);
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const reason = reasonInput.value.trim();
        const author = authorInput.value.trim() || 'engineer';
        if (!reason) return;
        s.callbacks.onSubmitQuickWaive(
          {
            id: `W-${target.rule_id}-${Date.now()}`,
            rule_id: target.rule_id,
            hier_path: target.hier_path,
            signal: target.signal,
            ast_fingerprint: target.ast_fingerprint,
            author,
            reason,
            ticket: ticketInput.value.trim() || undefined,
          },
          target.providerId,
        );
      });
      s.quickWaiveSlot.append(form);
    }
  }

  // Update virtualized viewport & recycle row pool in O(visibleCount).
  if (win.totalCount === 0) {
    s.emptyEl.style.display = '';
    s.scrollEl.style.display = 'none';
    for (const r of s.rowPool) {
      r.item = undefined;
      r.root.style.display = 'none';
    }
    return;
  }

  s.emptyEl.style.display = 'none';
  s.scrollEl.style.display = '';
  // When mounted in a height-constrained panel (e.g. Dockview `.vp-panel-host`), flex `1 1 0`
  // keeps `scrollEl` strictly bounded to panel height. When mounted in an auto-height container
  // (`clientHeight === 0`), apply explicit `viewportHeight` so `scrollEl` never expands to `spacerEl`.
  const parentBounded = typeof container.clientHeight === 'number' && container.clientHeight > 0;
  if (!parentBounded && typeof model.viewportHeight === 'number' && model.viewportHeight > 0) {
    s.scrollEl.style.height = `${model.viewportHeight}px`;
  } else if (parentBounded) {
    s.scrollEl.style.height = '';
  }
  s.spacerEl.style.height = `${win.totalHeightPx}px`;
  if (typeof model.scrollTop === 'number' && s.scrollEl.scrollTop !== model.scrollTop) {
    s.scrollEl.scrollTop = model.scrollTop;
  }
  s.rowsLayer.style.transform = `translateY(${win.offsetY}px)`;

  const needed = model.visibleRows.length;
  while (s.rowPool.length < needed) {
    const rec = createRecycledRow(s);
    s.rowPool.push(rec);
    s.rowsLayer.append(rec.root);
  }

  for (let i = 0; i < s.rowPool.length; i += 1) {
    const rec = s.rowPool[i]!;
    if (i >= needed) {
      rec.item = undefined;
      rec.root.style.display = 'none';
      continue;
    }
    const rowData = model.visibleRows[i]!;
    rec.root.style.display = '';
    rec.root.style.height = `${win.rowHeight}px`;

    const item = rowData.item;
    const rca = rowData.rca;
    rec.item = item;
    rec.clusterId = rca?.kind === 'cluster-root' ? rca.clusterId : undefined;
    if (!item) {
      rec.rcaBtn.style.display = 'none';
      rec.root.style.paddingLeft = '';
      rec.root.className = 'vp-ci-row vp-ci-row-loading';
      rec.sevSpan.textContent = '...';
      rec.tierSpan.textContent = '';
      rec.ruleSpan.textContent = `#${rowData.index + 1}`;
      rec.hierSpan.textContent = 'Loading...';
      rec.locSpan.textContent = '';
      rec.msgSpan.textContent = '';
      rec.provSpan.textContent = '';
      continue;
    }

    const rcaClass =
      rca?.kind === 'cluster-root'
        ? ' vp-ci-rca-root'
        : rca?.kind === 'cluster-derived'
          ? ' vp-ci-rca-derived'
          : '';
    rec.root.className = item.waived_by
      ? `vp-ci-row vp-ci-sev-${item.severity.toLowerCase()} vp-ci-waived${rcaClass}`
      : `vp-ci-row vp-ci-sev-${item.severity.toLowerCase()}${rcaClass}`;

    if (model.selected?.id === item.id && model.selected.providerId === item.providerId) {
      rec.root.className += ' vp-ci-selected';
    }
    rec.waiveBtn.disabled = Boolean(item.waived_by) || model.canWaive?.(item) === false;
    rec.coneBtn.disabled = model.canInspect?.(item) === false;
    if (rca?.kind === 'cluster-root' && rca.derivedCount > 0) {
      rec.rcaBtn.style.display = '';
      rec.rcaBtn.textContent = rca.collapsed ? `▸ +${rca.derivedCount}` : `▾ -${rca.derivedCount}`;
      rec.root.style.paddingLeft = '';
    } else if (rca?.kind === 'cluster-derived') {
      rec.rcaBtn.style.display = 'none';
      rec.root.style.paddingLeft = '20px';
    } else {
      rec.rcaBtn.style.display = 'none';
      rec.root.style.paddingLeft = '';
    }

    rec.sevSpan.textContent = item.waived_by ? `${item.severity} [W]` : item.severity;
    rec.tierSpan.textContent = item.tier;
    rec.ruleSpan.textContent = item.rule_id;
    rec.hierSpan.textContent = item.signal && !item.hier_path.endsWith(`.${item.signal}`)
      ? [item.hier_path, item.signal].filter(Boolean).join('.') : item.hier_path;
    const baseFile = item.span.file.split('/').pop() ?? item.span.file;
    rec.locSpan.textContent = `${baseFile}:${item.span.start_line}:${item.span.start_col}`;
    rec.msgSpan.textContent =
      rca?.kind === 'cluster-derived' ? `↳ ${item.message}` : item.message;
    rec.provSpan.textContent = item.providerId;
    rec.root.title = `${item.rule_id} · ${item.rule_name} · ${item.providerId}\n${item.message}\n${rec.hierSpan.textContent} · ${item.span.file}:${item.span.start_line}`;
  }
}

// ---------------- Hierarchy Tree Panel ----------------

export interface HierarchyPanelRenderModel {
  readonly topModule?: string;
  readonly notice?: string;
  readonly filterText: string;
  readonly activeHierPath?: string;
  readonly roots: ReadonlyArray<HierarchyTreeNodeView>;
}

export interface HierarchyPanelCallbacks {
  onSetTop?(): void;
  onFilterChange(text: string): void;
  onSelectNode(node: HierarchyTreeNodeView): void;
  onOpenSource?(node: HierarchyTreeNodeView): void;
  onOpenBlockSchematic(node: HierarchyTreeNodeView): void;
  onClearSelection(): void;
  onRefresh(): void;
  onNodeContextMenu?(
    pos: { readonly x: number; readonly y: number },
    node: HierarchyTreeNodeView,
  ): void;
}

interface HierarchyDomScaffold {
  readonly root: HTMLElement;
  readonly filterInput: HTMLInputElement;
  readonly treeSlot: HTMLElement;
  callbacks: HierarchyPanelCallbacks;
}

const hierarchyScaffolds = new WeakMap<HTMLElement, HierarchyDomScaffold>();

function ensureHierarchyScaffold(
  container: HTMLElement,
  callbacks: HierarchyPanelCallbacks,
): HierarchyDomScaffold {
  const existing = hierarchyScaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.callbacks = callbacks;
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-ci-hierarchy';

  const header = document.createElement('div');
  header.className = 'vp-ci-toolbar';
  const filterInput = document.createElement('input');
  filterInput.placeholder = 'Filter modules / instances';
  const clearBtn = document.createElement('button');
  clearBtn.textContent = 'All';
  const refreshBtn = document.createElement('button');
  refreshBtn.textContent = 'Refresh';
  header.append(filterInput, clearBtn, refreshBtn);

  const treeSlot = document.createElement('div');
  treeSlot.className = 'vp-ci-hier-tree';

  root.append(header, treeSlot);
  container.append(root);

  const scaffold: HierarchyDomScaffold = {
    root,
    filterInput,
    treeSlot,
    callbacks,
  };
  filterInput.addEventListener('input', () => scaffold.callbacks.onFilterChange(filterInput.value));
  clearBtn.addEventListener('click', () => scaffold.callbacks.onClearSelection());
  refreshBtn.addEventListener('click', () => scaffold.callbacks.onRefresh());

  hierarchyScaffolds.set(container, scaffold);
  return scaffold;
}

function renderHierarchyNodes(
  nodes: ReadonlyArray<HierarchyTreeNodeView>,
  depth: number,
  activeHierPath: string | undefined,
  scaffold: HierarchyDomScaffold,
): HTMLElement {
  const ul = document.createElement('ul');
  ul.className = 'vp-ci-hier-list';
  for (const node of nodes) {
    const li = document.createElement('li');
    li.style.paddingLeft = `${depth * 12}px`;

    const row = document.createElement('div');
    row.className =
      node.hierPath === activeHierPath
        ? 'vp-ci-hier-row vp-ci-hier-active'
        : 'vp-ci-hier-row';

    const label = document.createElement('span');
    label.textContent =
      node.instanceName === node.module
        ? node.module
        : `${node.instanceName} (${node.module})`;
    row.append(label);

    if (node.rolledUpFindings > 0) {
      const badge = document.createElement('span');
      badge.className = 'vp-ci-hier-badge';
      badge.textContent =
        node.directFindings !== node.rolledUpFindings
          ? `● ${node.directFindings}/${node.rolledUpFindings}`
          : `● ${node.directFindings}`;
      row.append(badge);
    }

    const blockBtn = document.createElement('button');
    blockBtn.textContent = 'Block';
    blockBtn.addEventListener('click', (ev) => {
      ev.stopPropagation?.();
      scaffold.callbacks.onOpenBlockSchematic(node);
    });
    row.append(blockBtn);

    row.addEventListener('click', () => scaffold.callbacks.onSelectNode(node));
    if (node.file && scaffold.callbacks.onOpenSource) {
      row.title = `Double-click to open ${node.module} in ${node.file}`;
      row.addEventListener('dblclick', ev => {
        if (ev.target !== blockBtn) scaffold.callbacks.onOpenSource?.(node);
      });
    }
    row.addEventListener('contextmenu', (ev) => {
      if (!scaffold.callbacks.onNodeContextMenu) return;
      ev.preventDefault();
      ev.stopPropagation();
      scaffold.callbacks.onNodeContextMenu({ x: ev.clientX, y: ev.clientY }, node);
    });
    li.append(row);

    if (node.children.length > 0) {
      li.append(renderHierarchyNodes(node.children, depth + 1, activeHierPath, scaffold));
    }
    ul.append(li);
  }
  return ul;
}

export function renderHierarchyPanel(
  container: HTMLElement,
  model: HierarchyPanelRenderModel,
  callbacks: HierarchyPanelCallbacks,
): void {
  const s = ensureHierarchyScaffold(container, callbacks);
  if (s.filterInput.value !== model.filterText) {
    s.filterInput.value = model.filterText;
  }
  s.treeSlot.innerHTML = '';
  if (callbacks.onSetTop) {
    const top = document.createElement('button');
    top.className = 'vp-btn vp-btn-sm';
    top.textContent = `Top: ${model.topModule ?? 'Auto'} · Set Top…`;
    top.addEventListener('click', callbacks.onSetTop);
    s.treeSlot.append(top);
  }
  if (model.notice) {
    const notice = document.createElement('p');
    notice.textContent = model.notice;
    s.treeSlot.append(notice);
  }
  if (model.roots.length === 0) {
    if (model.notice && !model.filterText) return;
    const p = document.createElement('p');
    p.textContent = model.filterText ? 'No matching modules or instances.'
      : 'No hierarchy available. Check the top module, filelists and analysis provider.';
    s.treeSlot.append(p);
    return;
  }
  s.treeSlot.append(renderHierarchyNodes(model.roots, 0, model.activeHierPath, s));
}

// ---------------- Waiver Manager Panel ----------------

export interface WaiversPanelRenderModel {
  readonly providers: ReadonlyArray<{ readonly id: string; readonly formatLabel: string }>;
  readonly selectedProviderId?: string;
  readonly waivers: ReadonlyArray<WaiverEntry>;
  readonly usages: ReadonlyMap<string, number>;
  readonly audit: {
    readonly total_findings: number;
    readonly waived_findings: number;
    readonly active_findings: number;
    readonly stale_waivers: ReadonlyArray<WaiverEntry>;
  };
}

export interface WaiversPanelCallbacks {
  onSelectProvider(providerId: string): void;
  onAddWaiver(entry: WaiverEntry): void;
  onRemoveWaiver(id: string): void;
  onPromoteWaivers(prefix: string, outputPath?: string): void;
  onRefreshAudit(): void;
  onWaiverContextMenu?(
    pos: { readonly x: number; readonly y: number },
    waiver: WaiverEntry,
  ): void;
}

interface WaiversDomScaffold {
  readonly root: HTMLElement;
  readonly providerSelect: HTMLSelectElement;
  readonly auditSummary: HTMLElement;
  readonly staleSlot: HTMLElement;
  readonly listSlot: HTMLElement;
  callbacks: WaiversPanelCallbacks;
}

const waiversScaffolds = new WeakMap<HTMLElement, WaiversDomScaffold>();

function ensureWaiversScaffold(
  container: HTMLElement,
  callbacks: WaiversPanelCallbacks,
): WaiversDomScaffold {
  const existing = waiversScaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.callbacks = callbacks;
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-ci-waivers';

  const header = document.createElement('div');
  header.className = 'vp-ci-toolbar';
  const providerSelect = document.createElement('select');
  const auditSummary = document.createElement('span');
  auditSummary.className = 'vp-ci-audit-summary';
  const auditBtn = document.createElement('button');
  auditBtn.textContent = 'Run Audit';
  header.append(providerSelect, auditSummary, auditBtn);

  // Persistent Add Object-Level Waiver form (never loses input focus during rerenders).
  const addForm = document.createElement('form');
  addForm.className = 'vp-ci-waiver-add-form';
  const ruleIn = document.createElement('input');
  ruleIn.placeholder = 'Rule ID';
  const hierIn = document.createElement('input');
  hierIn.placeholder = 'Hierarchy path / glob';
  const sigIn = document.createElement('input');
  sigIn.placeholder = 'Signal (optional)';
  const authorIn = document.createElement('input');
  authorIn.placeholder = 'Author';
  const reasonIn = document.createElement('input');
  reasonIn.placeholder = 'Reason';
  const addBtn = document.createElement('button');
  addBtn.type = 'submit';
  addBtn.textContent = 'Add Waiver';
  addForm.append(ruleIn, hierIn, sigIn, authorIn, reasonIn, addBtn);

  // Persistent Promote Waivers form (IP -> SoC hierarchy prefix promotion).
  const promoteForm = document.createElement('form');
  promoteForm.className = 'vp-ci-waiver-promote-form';
  const prefixIn = document.createElement('input');
  prefixIn.placeholder = 'Promote prefix (e.g. soc_top.u_sub)';
  const outIn = document.createElement('input');
  outIn.placeholder = 'Output path (optional)';
  const promoteBtn = document.createElement('button');
  promoteBtn.type = 'submit';
  promoteBtn.textContent = 'Promote';
  promoteForm.append(prefixIn, outIn, promoteBtn);

  const staleSlot = document.createElement('div');
  staleSlot.className = 'vp-ci-stale-waivers';

  const listSlot = document.createElement('div');
  listSlot.className = 'vp-ci-waiver-list';

  root.append(header, addForm, promoteForm, staleSlot, listSlot);
  container.append(root);

  const scaffold: WaiversDomScaffold = {
    root,
    providerSelect,
    auditSummary,
    staleSlot,
    listSlot,
    callbacks,
  };

  providerSelect.addEventListener('change', () => {
    if (providerSelect.value) scaffold.callbacks.onSelectProvider(providerSelect.value);
  });
  auditBtn.addEventListener('click', () => scaffold.callbacks.onRefreshAudit());
  addForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const rule_id = ruleIn.value.trim();
    const hier_path = hierIn.value.trim();
    const author = authorIn.value.trim();
    const reason = reasonIn.value.trim();
    if (!rule_id || !hier_path || !author || !reason) return;
    scaffold.callbacks.onAddWaiver({
      id: `W-${rule_id}-${Date.now()}`,
      rule_id,
      hier_path,
      signal: sigIn.value.trim() || undefined,
      author,
      reason,
    });
    reasonIn.value = '';
  });
  promoteForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const prefix = prefixIn.value.trim();
    if (!prefix) return;
    scaffold.callbacks.onPromoteWaivers(prefix, outIn.value.trim() || undefined);
  });

  waiversScaffolds.set(container, scaffold);
  return scaffold;
}

export function renderWaiversPanel(
  container: HTMLElement,
  model: WaiversPanelRenderModel,
  callbacks: WaiversPanelCallbacks,
): void {
  const s = ensureWaiversScaffold(container, callbacks);

  const keys = model.providers.map((p) => p.id).join('\0');
  if (s.providerSelect.dataset?.['keys'] !== keys) {
    s.providerSelect.innerHTML = '';
    if (model.providers.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No waiver provider';
      s.providerSelect.append(opt);
    } else {
      for (const p of model.providers) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.id} (${p.formatLabel})`;
        s.providerSelect.append(opt);
      }
    }
    if (s.providerSelect.dataset) {
      s.providerSelect.dataset['keys'] = keys;
    }
  }
  if (model.selectedProviderId && s.providerSelect.value !== model.selectedProviderId) {
    s.providerSelect.value = model.selectedProviderId;
  }

  const a = model.audit;
  s.auditSummary.textContent = `Total: ${a.total_findings} | Active: ${a.active_findings} | Waived: ${a.waived_findings} | Stale: ${a.stale_waivers.length}`;

  s.staleSlot.innerHTML = '';
  if (a.stale_waivers.length > 0) {
    const heading = document.createElement('strong');
    heading.textContent = `Stale Waivers (${a.stale_waivers.length})`;
    const ul = document.createElement('ul');
    for (const sw of a.stale_waivers) {
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = `[STALE] ${sw.id} — ${sw.rule_id} @ ${sw.hier_path} (${sw.reason})`;
      const rmBtn = document.createElement('button');
      rmBtn.textContent = 'Remove';
      rmBtn.addEventListener('click', () => s.callbacks.onRemoveWaiver(sw.id));
      li.append(span, rmBtn);
      ul.append(li);
    }
    s.staleSlot.append(heading, ul);
  }

  s.listSlot.innerHTML = '';
  if (model.waivers.length === 0) {
    const p = document.createElement('p');
    p.textContent = 'No object-level waivers registered.';
    s.listSlot.append(p);
    return;
  }

  const ul = document.createElement('ul');
  for (const w of model.waivers) {
    const li = document.createElement('li');
    const hits = model.usages.get(w.id) ?? 0;
    const span = document.createElement('span');
    span.textContent = `${w.id} | ${w.rule_id} | ${w.hier_path}${w.signal ? `.${w.signal}` : ''} | hits=${hits} | ${w.author}: ${w.reason}`;
    const rmBtn = document.createElement('button');
    rmBtn.textContent = 'Remove';
    rmBtn.addEventListener('click', () => s.callbacks.onRemoveWaiver(w.id));
    li.addEventListener('contextmenu', (ev) => {
      if (!s.callbacks.onWaiverContextMenu) return;
      ev.preventDefault();
      ev.stopPropagation();
      s.callbacks.onWaiverContextMenu({ x: ev.clientX, y: ev.clientY }, w);
    });
    li.append(span, rmBtn);
    ul.append(li);
  }
  s.listSlot.append(ul);
}
