import { Context } from 'cordis';
import { createLspRange0Based, type LspRange0Based } from '@vplatform/contracts';
import type {
  ActiveInstanceContext,
  EvaluatedDiagnostic,
  HierarchyNodeSummary,
  RootCauseCluster,
  WaiverEntry,
} from '@vplatform/contracts';
import {
  buildHierarchyTree,
  type HierarchyTreeNodeView,
} from './hierarchyModel.js';
import {
  buildRcaFoldedRows,
  type RcaFoldedResult,
  type RcaFoldedRow,
  type RcaFoldedRowKind,
} from './rcaModel.js';
import {
  disposeFindingsScaffold,
  getFindingsViewportHeight,
  renderFindingsPanel,
  renderHierarchyPanel,
  renderWaiversPanel,
} from './renderer.js';
import { collectRules, createReview, type RuleSummary } from './review.js';
import { buildSarif210Report, type Sarif210Log } from './sarif.js';
import {
  DEFAULT_DIAGNOSTIC_FILTER,
  VirtualDiagnosticStore,
  computeVirtualWindow,
  type DiagnosticFilterState,
  type VirtualWindow,
} from './virtualTable.js';

export { buildHierarchyTree, type HierarchyTreeNodeView } from './hierarchyModel.js';
export {
  buildRcaFoldedRows,
  type RcaFoldedResult,
  type RcaFoldedRow,
  type RcaFoldedRowKind,
} from './rcaModel.js';
export {
  disposeFindingsScaffold,
  getFindingsViewportHeight,
  renderFindingsPanel,
  renderHierarchyPanel,
  renderWaiversPanel,
} from './renderer.js';
export { buildSarif210Report, type Sarif210Log } from './sarif.js';
export {
  DEFAULT_DIAGNOSTIC_FILTER,
  VirtualDiagnosticStore,
  computeVirtualWindow,
  type DiagnosticFilterState,
  type VirtualWindow,
} from './virtualTable.js';

export const name = 'vp-plugin-chipinsight';
export const inject = ['diagnostics', 'waiver', 'hierarchy', 'layout', 'command'] as const;

export interface ChipInsightPluginConfig {
  /** Auto-open Findings, Hierarchy, and Waivers panels on activation (defaults to true). */
  readonly openPanelsOnStart?: boolean;
  /** Virtual table fixed row height in px (defaults to 28). */
  readonly rowHeight?: number;
  /** Default virtual table viewport height in px (defaults to 420). */
  readonly viewportHeight?: number;
  /** Overscan rows above and below the viewport (defaults to 6). */
  readonly overscan?: number;
  /** Page size for VirtualDiagnosticStore (defaults to 200). */
  readonly pageSize?: number;
  /** Maximum pages retained in LRU cache (defaults to 25). */
  readonly maxCachedPages?: number;
  /** Optional sink invoked when clicking the UI Export SARIF button (defaults to browser download or workspace file write). */
  readonly onSarifExport?: (payload: {
    readonly fileName: string;
    readonly json: string;
    readonly sarif: unknown;
  }) => void | Promise<void>;
}

/**
 * Triggers a browser/Micro-Client file download for a SARIF 2.1.0 report.
 * Returns `true` if download was initiated, `false` when running in a headless environment.
 */
export function triggerSarifBrowserDownload(
  sarif: unknown,
  fileName = 'vplatform-findings.sarif',
): boolean {
  if (
    typeof document === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const json = `${JSON.stringify(sarif, null, 2)}\n`;
  const blob = new Blob([json], { type: 'application/sarif+json;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = fileName;
    a.style.display = 'none';
    document.body?.appendChild?.(a);
    a.click();
    a.remove?.();
    return true;
  } finally {
    if (typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

export interface WaiverAuditSummary {
  readonly total_findings: number;
  readonly waived_findings: number;
  readonly active_findings: number;
  readonly stale_waivers: WaiverEntry[];
}

export interface ChipInsightStateSnapshot {
  readonly revision: number;
  readonly filter: DiagnosticFilterState;
  readonly findingsTotal: number;
  readonly selectedFinding?: EvaluatedDiagnostic;
  readonly runningProviderId?: string;
  readonly ruleSummary?: RuleSummary;
  readonly hiddenDerivedCount: number;
  readonly expandedClusterIds: ReadonlyArray<string>;
  readonly virtualWindow: VirtualWindow;
  readonly visibleRows: ReadonlyArray<{
    readonly index: number;
    readonly item: EvaluatedDiagnostic | undefined;
    readonly rca?: RcaFoldedRow;
  }>;
  readonly clusters: ReadonlyArray<RootCauseCluster>;
  readonly hierarchyTree: ReadonlyArray<HierarchyTreeNodeView>;
  readonly activeHierPath?: string;
  readonly selectedWaiverProviderId?: string;
  readonly waivers: ReadonlyArray<WaiverEntry>;
  readonly waiverUsages: Record<string, number>;
  readonly audit: WaiverAuditSummary;
}

const EMPTY_AUDIT: WaiverAuditSummary = {
  total_findings: 0,
  waived_findings: 0,
  active_findings: 0,
  stale_waivers: [],
};

/**
 * Built-in zero-privilege ChipInsight Diagnostics, Hierarchy & Waiver plugin.
 *
 * Strictly engine-neutral (depends only on `cordis` + `@vplatform/contracts`):
 * - Virtualized Findings table backed by paged LRU `VirtualDiagnosticStore` (100k+ @ 60fps).
 * - Module/instance Hierarchy tree with direct + rolled-up active finding counts.
 * - Object-level Waiver CRUD, IP->SoC promotion, and stale-waiver auditing.
 * - SARIF 2.1.0 export with structural `partialFingerprints` and waiver `suppressions`.
 * - Reactive sync via `'analysis/revisionChanged'` and `'workspace/snapshotChanged'`.
 */
export function apply(ctx: Context, config: ChipInsightPluginConfig = {}): void {
  const rowHeight = Math.max(16, config.rowHeight ?? 28);
  const defaultViewportHeight = Math.max(100, config.viewportHeight ?? 420);
  const overscan = Math.max(0, config.overscan ?? 6);

  const store = new VirtualDiagnosticStore((query) => ctx.diagnostics.queryDiagnostics(query), {
    pageSize: config.pageSize ?? 200,
    maxCachedPages: config.maxCachedPages ?? 25,
  });

  let scrollTop = 0;
  let clusters: RootCauseCluster[] = [];
  const expandedClusterIds = new Set<string>();
  let hierarchyRaw: HierarchyNodeSummary[] = [];
  let hierarchyRequest = 0;
  let hierarchyNotice: string | undefined;
  let hierarchyFilter = '';
  let activeHierPath: string | undefined = ctx.hierarchy.getActiveInstance()?.activeHierPath;
  let selectedWaiverProviderId: string | undefined;
  let waivers: WaiverEntry[] = [];
  let waiverUsages = new Map<string, number>();
  let audit: WaiverAuditSummary = EMPTY_AUDIT;
  let quickWaiveTarget: EvaluatedDiagnostic | undefined;
  let statusMessage: string | undefined;
  let localRevision = 0;
  let observedRevisionEvents = 0;
  let suppressAutoRefreshDepth = 0;
  let refreshGen = 0;
  let disposed = false;

  let review: ReturnType<typeof createReview> | undefined;
  let summary: RuleSummary | undefined;
  let summaryError: string | undefined;
  let summaryRequest = 0;
  let selected: EvaluatedDiagnostic | undefined;
  let running: { providerId: string; snapshotId: string } | undefined;
  let runStatus: string | undefined;
  let queryError: string | undefined;

  let findingsContainer: HTMLElement | undefined;
  let hierarchyContainer: HTMLElement | undefined;
  let waiversContainer: HTMLElement | undefined;

  ctx.effect(() => () => {
    disposed = true;
    review = undefined;
    disposeFindingsScaffold(findingsContainer);
    findingsContainer = undefined;
    hierarchyContainer = undefined;
    waiversContainer = undefined;
    quickWaiveTarget = undefined;
  });

  const currentViewportHeight = (): number => {
    const measuredInner = getFindingsViewportHeight(findingsContainer);
    if (measuredInner !== undefined) return measuredInner;
    const h = findingsContainer?.clientHeight;
    return typeof h === 'number' && h > 80 ? Math.max(100, h - 80) : defaultViewportHeight;
  };

  const getRcaFolded = (): RcaFoldedResult | undefined => {
    if (!store.getFilter().groupByCluster) return undefined;
    return buildRcaFoldedRows(store.getClientFilteredItems(), clusters, expandedClusterIds);
  };

  const getEffectiveTotalCount = (): number => {
    const folded = getRcaFolded();
    return folded ? folded.rows.length : store.getTotalCount();
  };

  const getCurrentWindow = (): VirtualWindow =>
    computeVirtualWindow({
      totalCount: getEffectiveTotalCount(),
      scrollTop,
      viewportHeight: currentViewportHeight(),
      rowHeight,
      overscan,
    });

  const getVisibleRowsForWindow = (
    win: VirtualWindow,
  ): Array<{
    readonly index: number;
    readonly item: EvaluatedDiagnostic | undefined;
    readonly rca?: RcaFoldedRow;
  }> => {
    const folded = getRcaFolded();
    if (!folded) {
      return store.getLoadedRowsInRange(win.startIndex, win.endIndex);
    }
    const out: Array<{
      readonly index: number;
      readonly item: EvaluatedDiagnostic | undefined;
      readonly rca?: RcaFoldedRow;
    }> = [];
    const limit = Math.min(win.endIndex, folded.rows.length);
    for (let idx = win.startIndex; idx < limit; idx += 1) {
      const rca = folded.rows[idx]!;
      out.push({ index: idx, item: rca.item, rca });
    }
    return out;
  };

  const clampScrollAfterFoldChange = (): void => {
    const maxScroll = Math.max(0, getEffectiveTotalCount() * rowHeight - currentViewportHeight());
    if (scrollTop > maxScroll) {
      scrollTop = maxScroll;
    }
  };

  const toggleCluster = (clusterId: string, providerId?: string): void => {
    const cid = clusterId.trim();
    if (!cid) return;
    const keys = new Set<string>();
    if (providerId) {
      keys.add(`${providerId}\0${cid}`);
    } else {
      for (const item of store.getClientFilteredItems()) {
        if (item.cluster_id?.trim() === cid) keys.add(`${item.providerId}\0${cid}`);
      }
      if (!keys.size) keys.add(cid);
    }
    const collapse = Array.from(keys).every(key => expandedClusterIds.has(key));
    for (const key of keys) {
      if (collapse) expandedClusterIds.delete(key);
      else expandedClusterIds.add(key);
    }
    clampScrollAfterFoldChange();
    rerenderFindings();
  };

  const collapseAllClusters = (): void => {
    expandedClusterIds.clear();
    clampScrollAfterFoldChange();
    rerenderFindings();
  };

  const expandAllClusters = (): void => {
    for (const c of clusters) {
      expandedClusterIds.add(`${c.providerId}\0${c.cluster_id}`);
    }
    for (const item of store.getClientFilteredItems()) {
      if (item.cluster_id?.trim()) {
        expandedClusterIds.add(`${item.providerId}\0${item.cluster_id.trim()}`);
      }
    }
    rerenderFindings();
  };

  const resolveWaiverProvider = (providerId?: string) => {
    // Never apply a finding from one provider to another provider's waiver file.
    const p = providerId !== undefined
      ? ctx.waiver.listProviders().find(provider => provider.id === providerId)
      : ctx.waiver.getProvider(selectedWaiverProviderId) ?? ctx.waiver.getProvider();
    if (p || !providerId) selectedWaiverProviderId = p?.id;
    return p;
  };

  const findingsPanel = {
    id: 'vp-chipinsight-findings', title: 'Findings', component: 'chipinsight-findings', location: 'bottom',
  } as const;
  const hierarchyPanel = {
    id: 'vp-chipinsight-hierarchy', title: 'Hierarchy', component: 'chipinsight-hierarchy', location: 'left',
  } as const;
  const openReview = () => {
    ctx.layout.openPanel(hierarchyPanel);
    ctx.layout.openPanel(findingsPanel);
    ctx.layout.openPanel({
      id: 'vp-chipinsight-review', title: 'ChipInsight', component: 'chipinsight-review', location: 'right',
    });
  };

  const canInspect = (item: EvaluatedDiagnostic) =>
    Boolean(ctx.get('schematic')?.listDataProviders().some(p => p.id === item.providerId && p.getConeForDiagnostic));
  const canWaive = (item: EvaluatedDiagnostic) =>
    Boolean(item.hier_path && ctx.waiver.getProvider(item.providerId) && !item.waived_by);
  const renderReview = () => {
    if (!review || disposed) return;
    const snapshot = ctx.get('workspace')?.getActiveSnapshot();
    const providers = ctx.diagnostics.listProviders();
    const filter = store.getFilter();
    const progress = providers.filter(p => !filter.providerIds?.length || filter.providerIds.includes(p.id))
      .map(p => p.getProgress?.()).find(job => job && job.snapshotId === snapshot?.snapshotId);
    review({
      target: snapshot && [snapshot.targetName, snapshot.topModule].filter(Boolean).join(' · '),
      providers, filter, summary, selected,
      running: running?.providerId ?? (progress?.running ? 'background' : undefined),
      notice: progress?.message || summaryError || runStatus,
      canWaive: Boolean(selected && canWaive(selected)),
      canInspect: Boolean(selected && canInspect(selected)),
    });
  };
  const refreshSummary = async () => {
    if (!review) return;
    const request = ++summaryRequest;
    const current = () => !disposed && request === summaryRequest;
    summary = undefined;
    summaryError = undefined;
    renderReview();
    try {
      const result = await collectRules(ctx.diagnostics.listProviders(), store.getFilter(), current);
      if (current()) summary = result;
    } catch (error) {
      if (current()) summaryError = error instanceof Error ? error.message : String(error);
    }
    if (current()) renderReview();
  };

  const reportFailure = (error: unknown) => {
    if (disposed) return;
    statusMessage = error instanceof Error ? error.message : String(error);
    ctx.get('activity')?.failure('ChipInsight', 'Action failed', error);
    rerenderFindings();
  };
  const inspect = (item: EvaluatedDiagnostic) => {
    void ctx.get('schematic')?.openConeForDiagnostic(item.providerId, item.id).catch(reportFailure);
  };

  const rerenderFindings = (): void => {
    if (disposed || !findingsContainer) return;
    const folded = getRcaFolded();
    const win = getCurrentWindow();
    renderFindingsPanel(
      findingsContainer,
      {
        filter: store.getFilter(),
        providers: ctx.diagnostics
          .listProviders()
          .map((p) => ({ id: p.id, displayName: p.displayName })),
        scrollTop,
        viewportHeight: currentViewportHeight(),
        window: win,
        visibleRows: getVisibleRowsForWindow(win),
        clusters,
        hiddenDerivedCount: folded?.hiddenDerivedCount ?? 0,
        quickWaiveTarget,
        selected, canWaive, canInspect,
        statusMessage: queryError ?? statusMessage,
      },
      {
        onFilterChange: (patch) => {
          void applyFilter(patch);
        },
        onScroll: (nextScrollTop) => {
          void handleScroll(nextScrollTop);
        },
        onViewportResize: () => {
          void handleScroll(scrollTop);
        },
        onToggleCluster: toggleCluster,
        onCollapseAllClusters: () => {
          collapseAllClusters();
        },
        onExpandAllClusters: () => {
          expandAllClusters();
        },
        onJumpToFinding: (item) => {
          void jumpToFinding(item, false).catch(reportFailure);
        },
        onJumpUpstream: (item) => {
          void jumpToFinding(item, true).catch(reportFailure);
        },
        onInspectCone: inspect,
        onRequestQuickWaive: (item) => {
          quickWaiveTarget = item;
          rerenderFindings();
        },
        onSubmitQuickWaive: (entry, providerId) => {
          quickWaiveTarget = undefined;
          void addWaiver(entry, providerId).catch(reportFailure);
        },
        onExportSarif: () => {
          void handleUiExportSarif();
        },
        onRefresh: () => {
          void refreshAll();
        },
        onRowContextMenu: (pos, item) => {
          const menu = ctx.get('contextMenu');
          if (!menu) return;
          const copyText = (txt: string) => {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(txt).catch(() => {});
            }
          };
          const loc = `${item.span.file}:${item.span.start_line}:${item.span.start_col}`;
          menu.show(pos, [
            {
              label: 'Jump to Source',
              action: () => void jumpToFinding(item, false).catch(reportFailure),
            },
            {
              label: 'Jump to Upstream Source',
              action: () => void jumpToFinding(item, true).catch(reportFailure),
            },
            {
              label: 'Inspect Logic Cone (Schematic)',
              disabled: !canInspect(item),
              action: () => inspect(item),
            },
            { separator: true },
            {
              label: item.waived_by ? `Already Waived (${item.waived_by})` : 'Quick Waive Finding…',
              disabled: !canWaive(item),
              tooltip: item.waived_by
                ? `Waived by ${item.waived_by}`
                : 'Create an object-level waiver for this diagnostic',
              action: () => {
                quickWaiveTarget = item;
                rerenderFindings();
              },
            },
            { separator: true },
            {
              label: `Filter by Rule '${item.rule_id}'`,
              action: () => void applyFilter({ ruleId: item.rule_id }),
            },
            {
              label: `Filter by Hierarchy '${item.hier_path}'`,
              action: () => void applyFilter({ hierPrefix: item.hier_path }),
            },
            { separator: true },
            {
              label: 'Copy Diagnostic Message',
              action: () => copyText(`[${item.rule_id}] ${item.message} (${loc})`),
            },
            {
              label: 'Copy Location',
              action: () => copyText(loc),
            },
          ]);
        },
      },
    );
  };

  const openModuleSource = async (node: HierarchyTreeNodeView): Promise<void> => {
    if (!node.file) return;
    const editor = ctx.get('editor');
    if (!editor) {
      await ctx.command.executeCommand('editor.openFile', node.file);
      return;
    }
    const doc = await editor.openFile(node.file, { focus: true });
    const lsp = ctx.get('lsp');
    if (!lsp?.getActiveServer(doc.languageId)) return;
    type Range = Pick<LspRange0Based, 'start' | 'end'>;
    const symbols = await lsp.request<unknown, Array<{
      name: string; kind: number; selectionRange?: Range; range?: Range; location?: { range: Range };
    }>>(doc.languageId, 'textDocument/documentSymbol', { textDocument: { uri: doc.uri } });
    const symbol = symbols?.find(s => s.name === node.module && s.kind === 2);
    const location = symbol?.selectionRange ?? symbol?.location?.range ?? symbol?.range;
    if (!location || disposed || editor.getDocumentState(doc.uri)?.version !== doc.version) return;
    // Some servers report a single character or the entire declaration as the range.
    const start = location.start;
    const line = editor.getDocumentText(doc.uri)?.split(/\r?\n/, start.line + 1)[start.line];
    const end = line?.startsWith(node.module, start.character)
      ? { ...start, character: start.character + node.module.length } : location.end;
    await editor.openSpan(createLspRange0Based({ uri: doc.uri, start, end }), { focus: true, highlight: true });
  };

  const openHierarchyNode = (node: HierarchyTreeNodeView): void => {
    void openModuleSource(node).catch(error =>
      ctx.get('activity')?.failure('Hierarchy', 'Could not open module source', error));
  };

  const rerenderHierarchy = (): void => {
    if (disposed || !hierarchyContainer) return;
    const roots = buildHierarchyTree(hierarchyRaw, hierarchyFilter);
    renderHierarchyPanel(
      hierarchyContainer,
      {
        topModule: ctx.get('workspace')?.getActiveSnapshot()?.topModule,
        notice: hierarchyNotice,
        filterText: hierarchyFilter,
        activeHierPath,
        roots,
      },
      {
        onSetTop: () => { void ctx.command.executeCommand('workbench.projectSettings', 'topModule'); },
        onFilterChange: (text) => {
          hierarchyFilter = text;
          rerenderHierarchy();
        },
        onSelectNode: (node) => {
          void selectHierarchyNode(node.hierPath, node.module, true);
        },
        onOpenSource: openHierarchyNode,
        onOpenBlockSchematic: (node) => {
          void ctx.get('schematic')?.openModuleBlock(node.module);
        },
        onClearSelection: () => {
          activeHierPath = undefined;
          void applyFilter({ hierPrefix: '' });
          rerenderHierarchy();
        },
        onRefresh: () => {
          void refreshAll();
        },
        onNodeContextMenu: (pos, node) => {
          const menu = ctx.get('contextMenu');
          if (!menu) return;
          const copyText = (txt: string) => {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(txt).catch(() => {});
            }
          };
          menu.show(pos, [
            {
              label: 'Filter Findings to Instance',
              action: () => void selectHierarchyNode(node.hierPath, node.module, true),
            },
            {
              label: 'Open Module Block Schematic',
              action: () => void ctx.get('schematic')?.openModuleBlock(node.module),
            },
            {
              label: 'Open Module Source File',
              disabled: !node.file,
              tooltip: node.file ? node.file : 'No source file recorded for this module',
              action: () => openHierarchyNode(node),
            },
            { separator: true },
            {
              label: 'Copy Hierarchy Path',
              action: () => copyText(node.hierPath),
            },
            {
              label: 'Clear Hierarchy Filter (Show All)',
              action: () => {
                activeHierPath = undefined;
                void applyFilter({ hierPrefix: '' });
                rerenderHierarchy();
              },
            },
          ]);
        },
      },
    );
  };

  const rerenderWaivers = (): void => {
    if (disposed || !waiversContainer) return;
    renderWaiversPanel(
      waiversContainer,
      {
        providers: ctx.waiver
          .listProviders()
          .map((p) => ({ id: p.id, formatLabel: p.formatLabel })),
        selectedProviderId: selectedWaiverProviderId,
        waivers,
        usages: waiverUsages,
        audit,
      },
      {
        onSelectProvider: (id) => {
          selectedWaiverProviderId = id;
          void refreshWaivers().then(() => rerenderWaivers());
        },
        onAddWaiver: (entry) => {
          void addWaiver(entry, selectedWaiverProviderId);
        },
        onRemoveWaiver: (id) => {
          void removeWaiver(id, selectedWaiverProviderId);
        },
        onPromoteWaivers: (prefix, outputPath) => {
          void promoteWaivers(prefix, outputPath, selectedWaiverProviderId);
        },
        onWaiverContextMenu: (pos, waiver) => {
          const menu = ctx.get('contextMenu');
          if (!menu) return;
          menu.show(pos, [
            {
              label: 'Copy Waiver ID',
              action: () => {
                if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                  void navigator.clipboard.writeText(waiver.id).catch(() => {});
                }
              },
            },
            {
              label: 'Filter Findings by Rule',
              action: () => void applyFilter({ ruleId: waiver.rule_id }),
            },
            { separator: true },
            {
              label: 'Remove Waiver',
              danger: true,
              action: () => void removeWaiver(waiver.id, selectedWaiverProviderId),
            },
          ]);
        },
        onRefreshAudit: () => {
          void refreshWaivers().then(() => rerenderWaivers());
        },
      },
    );
  };

  const rerenderAll = (): void => {
    rerenderFindings();
    rerenderHierarchy();
    rerenderWaivers();
  };

  const loadVisibleFindings = async (gen: number): Promise<void> => {
    try {
      const preWin = getCurrentWindow();
      const targetStart = preWin.totalCount > 0 ? preWin.startIndex : 0;
      const targetEnd =
        preWin.totalCount > 0
          ? preWin.endIndex
          : Math.max(1, Math.ceil(currentViewportHeight() / rowHeight) + overscan * 2);
      await store.ensureRangeLoaded(targetStart, targetEnd);
      if (disposed || gen !== refreshGen) return;

      // Clamp scrollTop if total findings shrank below the previous scroll offset.
      const maxScroll = Math.max(0, getEffectiveTotalCount() * rowHeight - currentViewportHeight());
      if (scrollTop > maxScroll) {
        scrollTop = maxScroll;
        const clampedWin = getCurrentWindow();
        await store.ensureRangeLoaded(clampedWin.startIndex, clampedWin.endIndex);
      }
    } catch (error) {
      if (!disposed && gen === refreshGen) {
        queryError = error instanceof Error ? error.message : String(error);
        store.setFilter({});
      }
    }
  };

  const refreshClusters = async (gen: number): Promise<void> => {
    try {
      const next = await ctx.diagnostics.getRootCauseClusters();
      if (!disposed && gen === refreshGen) {
        clusters = next;
      }
    } catch {
      if (!disposed && gen === refreshGen) {
        clusters = [];
      }
    }
  };

  const refreshHierarchy = async (): Promise<void> => {
    // Scrolling or filtering Findings must not invalidate a pending tree load.
    const request = ++hierarchyRequest;
    try {
      const top = ctx.get('workspace')?.getActiveSnapshot()?.topModule?.trim();
      let next = await ctx.hierarchy.getTree(top);
      let notice: string | undefined;
      if (top && !next.length && !disposed && request === hierarchyRequest) {
        next = await ctx.hierarchy.getTree();
        if (next.length) notice = `Top "${top}" not found. Showing all modules.`;
      }
      if (!disposed && request === hierarchyRequest) {
        hierarchyRaw = next;
        hierarchyNotice = notice;
      }
    } catch (error) {
      if (!disposed && request === hierarchyRequest) {
        hierarchyRaw = [];
        hierarchyNotice = error instanceof Error ? error.message : String(error);
      }
    }
    if (!disposed && request === hierarchyRequest) rerenderHierarchy();
  };

  const refreshWaivers = async (gen = refreshGen): Promise<void> => {
    const provider = resolveWaiverProvider();
    if (!provider) {
      if (!disposed && gen === refreshGen) {
        waivers = [];
        waiverUsages = new Map();
        audit = EMPTY_AUDIT;
      }
      return;
    }
    try {
      const [listed, audited] = await Promise.all([provider.list(), provider.audit()]);
      if (disposed || gen !== refreshGen) return;
      waivers = listed.waivers ?? [];
      waiverUsages = new Map();
      for (const u of listed.usages ?? []) {
        waiverUsages.set(u.waiver_id, u.hit_count);
      }
      audit = audited ?? EMPTY_AUDIT;
    } catch {
      if (!disposed && gen === refreshGen) {
        waivers = [];
        waiverUsages = new Map();
        audit = EMPTY_AUDIT;
      }
    }
  };

  const refreshAll = async (): Promise<void> => {
    if (disposed) return;
    const gen = ++refreshGen;
    statusMessage = undefined;
    selected = undefined;
    quickWaiveTarget = undefined;
    queryError = undefined;
    store.invalidate();
    void refreshSummary();
    await Promise.all([
      loadVisibleFindings(gen),
      refreshClusters(gen),
      refreshHierarchy(),
      refreshWaivers(gen),
    ]);
    if (!disposed && gen === refreshGen) {
      rerenderAll();
    }
  };

  const applyFilter = async (patch: Partial<DiagnosticFilterState>): Promise<void> => {
    scrollTop = 0;
    const previous = store.getFilter();
    selected = undefined;
    quickWaiveTarget = undefined;
    queryError = undefined;
    store.setFilter(patch);
    const next = store.getFilter();
    const providersChanged = previous.providerIds?.join('\0') !== next.providerIds?.join('\0');
    if (providersChanged && !running) runStatus = undefined;
    if (providersChanged || previous.file !== next.file || previous.hierPrefix !== next.hierPrefix ||
        previous.includeWaived !== next.includeWaived) {
      void refreshSummary();
    } else {
      renderReview();
    }
    const gen = ++refreshGen;
    await Promise.all([
      loadVisibleFindings(gen),
      patch.groupByCluster ? refreshClusters(gen) : Promise.resolve(),
    ]);
    if (!disposed && gen === refreshGen) {
      rerenderFindings();
    }
  };

  const handleScroll = async (nextScrollTop: number): Promise<void> => {
    scrollTop = Math.max(0, nextScrollTop);
    const win = getCurrentWindow();
    // Immediate O(visibleRows) render using already-cached rows so scrolling stays 60fps.
    rerenderFindings();
    const gen = refreshGen;
    try {
      await store.ensureRangeLoaded(win.startIndex, win.endIndex);
    } catch (error) {
      if (gen === refreshGen) reportFailure(error);
      return;
    }
    if (!disposed && gen === refreshGen) {
      rerenderFindings();
    }
  };

  const selectHierarchyNode = async (
    hierPath: string,
    moduleName?: string,
    filterFindings = true,
  ): Promise<void> => {
    activeHierPath = hierPath;
    const matched = hierarchyRaw.find((n) => n.hierPath === hierPath);
    const modName = moduleName ?? matched?.module ?? hierPath.split('.').pop() ?? hierPath;
    const instCtx: ActiveInstanceContext = {
      providerId: name,
      revision: localRevision,
      activeHierPath: hierPath,
      moduleName: modName,
      resolvedParams: {},
    };
    ctx.hierarchy.setActiveInstance(instCtx);
    if (filterFindings) {
      await applyFilter({ hierPrefix: hierPath });
    }
    rerenderHierarchy();
  };

  const jumpToFinding = async (
    item: EvaluatedDiagnostic,
    preferUpstream = false,
  ): Promise<void> => {
    selected = item;
    renderReview();
    rerenderFindings();
    let targetSpan = item.span;
    if (preferUpstream) {
      const sm = ctx.get('sourcemap');
      if (sm) {
        const mapped = await sm.resolveUpstream(item.span);
        if (mapped) {
          targetSpan = mapped.upstreamSpan;
        }
      }
    }

    const editor = ctx.get('editor');
    if (editor) {
      await editor.openSpan(targetSpan, { focus: true, highlight: true });
    } else {
      await ctx.command.executeCommand('editor.openSpan', targetSpan).catch(() => {});
    }

    if (!disposed && selected === item && item.hier_path) {
      // A provider may return an instance path or a fully qualified signal.
      // Preserve the original object for waivers and publish only the instance to other tools.
      const exact = hierarchyRaw.find(node => node.hierPath === item.hier_path);
      activeHierPath = !exact && item.signal && item.hier_path.endsWith(`.${item.signal}`)
        ? item.hier_path.slice(0, -item.signal.length - 1) : item.hier_path;
      const node = exact ?? hierarchyRaw.find(n => n.hierPath === activeHierPath);
      const modName = node?.module ?? activeHierPath.split('.').pop() ?? activeHierPath;
      ctx.hierarchy.setActiveInstance({
        providerId: item.providerId,
        revision: localRevision,
        activeHierPath,
        moduleName: modName,
        resolvedParams: {},
      });
      rerenderHierarchy();
    }
  };

  const addWaiver = async (
    entry: WaiverEntry,
    providerId?: string,
  ): Promise<{ ok: boolean; active_findings: number; waived_findings: number }> => {
    if (!entry.rule_id?.trim() || !entry.hier_path?.trim()) {
      throw new Error('Object-level waiver requires non-empty rule_id and hier_path');
    }
    if (!entry.author?.trim() || !entry.reason?.trim()) {
      throw new Error('Object-level waiver requires non-empty author and reason');
    }
    const provider = resolveWaiverProvider(providerId);
    if (!provider) {
      throw new Error('No waiver provider registered');
    }

    const revBefore = observedRevisionEvents;
    suppressAutoRefreshDepth += 1;
    let res: { ok: boolean; active_findings: number; waived_findings: number };
    try {
      res = await provider.add(entry);
      if (res.ok && observedRevisionEvents === revBefore) {
        localRevision += 1;
        ctx[Context.root].emit('analysis/revisionChanged', {
          providerId: provider.id,
          revision: localRevision,
          snapshotId: '',
          activeFindings: res.active_findings,
          waivedFindings: res.waived_findings,
          affectedUris: [],
        });
      }
    } finally {
      suppressAutoRefreshDepth -= 1;
    }
    await refreshAll();
    return res;
  };

  const removeWaiver = async (
    id: string,
    providerId?: string,
  ): Promise<{ removed: boolean; active_findings: number }> => {
    if (!id.trim()) {
      throw new Error('Waiver id must not be empty');
    }
    const provider = resolveWaiverProvider(providerId);
    if (!provider) {
      throw new Error('No waiver provider registered');
    }

    const revBefore = observedRevisionEvents;
    suppressAutoRefreshDepth += 1;
    let res: { removed: boolean; active_findings: number };
    try {
      res = await provider.remove(id);
      if (res.removed && observedRevisionEvents === revBefore) {
        localRevision += 1;
        ctx[Context.root].emit('analysis/revisionChanged', {
          providerId: provider.id,
          revision: localRevision,
          snapshotId: '',
          activeFindings: res.active_findings,
          waivedFindings: Math.max(0, audit.total_findings - res.active_findings),
          affectedUris: [],
        });
      }
    } finally {
      suppressAutoRefreshDepth -= 1;
    }
    await refreshAll();
    return res;
  };

  const promoteWaivers = async (
    prefix: string,
    outputPath?: string,
    providerId?: string,
  ): Promise<WaiverEntry[]> => {
    const cleanPrefix = prefix.trim();
    if (!cleanPrefix) {
      throw new Error('promoteWaivers requires a non-empty hierarchy prefix');
    }
    const provider = resolveWaiverProvider(providerId);
    if (!provider) {
      throw new Error('No waiver provider registered');
    }
    if (provider.promote) {
      const promoted = await provider.promote(cleanPrefix, outputPath);
      statusMessage = `Promoted ${promoted.length} waiver(s) under '${cleanPrefix}'`;
      rerenderFindings();
      return promoted;
    }

    // Engine-neutral fallback if provider does not implement native promote.
    const listed = await provider.list();
    const promoted: WaiverEntry[] = listed.waivers.map((w) => ({
      ...w,
      hier_path: `${cleanPrefix}.${w.hier_path}`,
    }));
    statusMessage = `Promoted ${promoted.length} waiver(s) under '${cleanPrefix}'`;
    rerenderFindings();
    return promoted;
  };

  const exportSarif = async (opts?: {
    outputPath?: string;
    providerId?: string;
    includeWaived?: boolean;
  }): Promise<Sarif210Log | unknown> => {
    const providers = ctx.diagnostics.listProviders();
    const activeProviderIds = opts?.providerId
      ? [opts.providerId]
      : store.getFilter().providerIds;
    const selectedProviders =
      activeProviderIds && activeProviderIds.length > 0
        ? providers.filter((p) => activeProviderIds.includes(p.id))
        : providers;

    // When a single matching provider exposes native exportSarif, prefer it (retains native codeFlows
    // and avoids transferring massive finding sets across IPC).
    if (selectedProviders.length === 1 && selectedProviders[0]!.exportSarif) {
      const nativeRes = await selectedProviders[0]!.exportSarif(opts?.outputPath);
      if (nativeRes !== undefined) {
        statusMessage = opts?.outputPath
          ? `Exported SARIF -> ${opts.outputPath}`
          : 'Exported SARIF (native provider)';
        rerenderFindings();
        return nativeRes;
      }
    }

    // Engine-neutral multi-provider SARIF 2.1.0 synthesis across ALL reported findings (never silently truncates).
    const collected: EvaluatedDiagnostic[] = [];
    const batchSize = 2000;
    let offset = 0;
    let expectedTotal: number | undefined;
    while (true) {
      const page = await ctx.diagnostics.queryDiagnostics({
        providerIds: activeProviderIds,
        include_waived: opts?.includeWaived ?? true,
        offset,
        limit: batchSize,
      });
      expectedTotal = Math.max(0, page.total);
      if (page.items.length === 0) break;
      collected.push(...page.items);
      offset += page.items.length;
      if (offset >= expectedTotal) break;
    }

    if (expectedTotal !== undefined && collected.length < expectedTotal) {
      throw new Error(
        `Incomplete SARIF export: collected ${collected.length} of ${expectedTotal} reported finding(s)`,
      );
    }

    const allWaivers: Array<WaiverEntry & { providerId: string }> = [];
    for (const wp of ctx.waiver.listProviders()) {
      if (!selectedProviders.some(p => p.id === wp.id)) continue;
      try {
        const listed = await wp.list();
        for (const waiver of listed.waivers) allWaivers.push({ ...waiver, providerId: wp.id });
      } catch {
        // Ignore degraded waiver provider during SARIF export.
      }
    }

    const providerNames = new Map(providers.map((p) => [p.id, p.displayName]));
    const sarif = buildSarif210Report({
      diagnostics: collected,
      waivers: allWaivers,
      providerNames,
    });

    if (opts?.outputPath) {
      const transport = ctx.get('transport');
      if (!transport) {
        throw new Error('Cannot write SARIF output file: host transport unavailable');
      }
      await transport.request('host/fs.writeText', {
        path: opts.outputPath,
        text: `${JSON.stringify(sarif, null, 2)}\n`,
      });
    }

    statusMessage = opts?.outputPath
      ? `Exported SARIF (${collected.length} finding(s)) -> ${opts.outputPath}`
      : `Built SARIF (${collected.length} finding(s))`;
    rerenderFindings();
    return sarif;
  };

  const handleUiExportSarif = async (): Promise<void> => {
    const fileName = 'vplatform-findings.sarif';
    try {
      if (config.onSarifExport) {
        const sarif = await exportSarif();
        const json = `${JSON.stringify(sarif, null, 2)}\n`;
        await config.onSarifExport({ fileName, json, sarif });
        statusMessage = `Exported SARIF -> ${fileName}`;
        rerenderFindings();
        return;
      }

      const canBrowserDownload =
        typeof document !== 'undefined' &&
        typeof Blob !== 'undefined' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function';

      if (canBrowserDownload) {
        const sarif = await exportSarif();
        if (triggerSarifBrowserDownload(sarif, fileName)) {
          statusMessage = `Downloaded SARIF -> ${fileName}`;
          rerenderFindings();
          return;
        }
      }

      const rootDir = ctx.get('workspace')?.getActiveSnapshot()?.rootDir;
      const transport = ctx.get('transport');
      if (rootDir && transport) {
        const outPath = `${rootDir.replace(/\/+$/, '')}/${fileName}`;
        await exportSarif({ outputPath: outPath });
        return;
      }

      statusMessage = 'SARIF export requires browser download or an open workspace path';
      rerenderFindings();
    } catch (err) {
      statusMessage = `SARIF export failed: ${err instanceof Error ? err.message : String(err)}`;
      rerenderFindings();
    }
  };

  const getStateSnapshot = (): ChipInsightStateSnapshot => {
    const folded = getRcaFolded();
    const win = getCurrentWindow();
    const usagesObj: Record<string, number> = {};
    for (const [k, v] of waiverUsages) {
      usagesObj[k] = v;
    }
    return {
      revision: localRevision,
      filter: store.getFilter(),
      findingsTotal: getEffectiveTotalCount(),
      selectedFinding: selected,
      runningProviderId: running?.providerId,
      ruleSummary: summary,
      hiddenDerivedCount: folded?.hiddenDerivedCount ?? 0,
      expandedClusterIds: [...new Set(Array.from(expandedClusterIds, key => key.slice(key.indexOf('\0') + 1)))],
      virtualWindow: win,
      visibleRows: getVisibleRowsForWindow(win),
      clusters,
      hierarchyTree: buildHierarchyTree(hierarchyRaw, hierarchyFilter),
      activeHierPath,
      selectedWaiverProviderId,
      waivers,
      waiverUsages: usagesObj,
      audit,
    };
  };

  const runAnalysis = async (id?: string) => {
    const snapshot = ctx.get('workspace')?.getActiveSnapshot();
    if (!snapshot) throw new Error('Open a workspace before running analysis');
    if (running) throw new Error('Analysis already running');
    const requested = id ? [id] : store.getFilter().providerIds;
    const candidates = ctx.diagnostics.listProviders().filter(p =>
      p.runAnalysis && (!requested?.length || requested.includes(p.id)));
    const provider = candidates[0];
    if (!provider?.runAnalysis) throw new Error('No runnable analysis provider for this selection');
    if (candidates.length > 1) throw new Error('Select a provider to run analysis');
    running = { providerId: provider.id, snapshotId: snapshot.snapshotId };
    runStatus = `Running ${provider.displayName}…`;
    renderReview();
    const current = () => !disposed &&
      ctx.get('workspace')?.getActiveSnapshot()?.snapshotId === snapshot.snapshotId &&
      ctx.diagnostics.listProviders().includes(provider);
    try {
      await provider.runAnalysis(snapshot);
      if (!current()) throw new Error('Analysis target or provider changed');
      runStatus = `${provider.displayName} completed`;
      await refreshAll();
    } catch (error) {
      if (current()) runStatus = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      running = undefined;
      if (!current()) runStatus = undefined;
      renderReview();
    }
    return getStateSnapshot();
  };

  // ---------------- Neutral Commands (LIFO auto-disposed on unmount) ----------------

  ctx.command.registerCommand({
    id: 'chipinsight.open',
    title: 'Open ChipInsight',
    category: 'ChipInsight',
    handler: openReview,
  });

  ctx.command.registerCommand({
    id: 'chipinsight.showFile',
    title: 'Show File Findings in ChipInsight',
    category: 'ChipInsight',
    handler: async (path: unknown) => {
      if (typeof path !== 'string' || !path.trim()) throw new Error('A source path is required');
      await applyFilter({ ...DEFAULT_DIAGNOSTIC_FILTER, providerIds: undefined, file: path });
      openReview();
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.runAnalysis',
    title: 'Run Target Analysis',
    category: 'ChipInsight',
    handler: (id?: unknown) => runAnalysis(typeof id === 'string' ? id : undefined),
  });

  ctx.command.registerCommand({
    id: 'chipinsight.refresh',
    title: 'ChipInsight: Refresh Diagnostics, Hierarchy & Waivers',
    category: 'ChipInsight',
    handler: async () => {
      await refreshAll();
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.setFilter',
    title: 'ChipInsight: Set Findings Filter',
    category: 'ChipInsight',
    handler: async (patch: unknown) => {
      if (!patch || typeof patch !== 'object') {
        throw new Error('chipinsight.setFilter requires a filter patch object');
      }
      await applyFilter(patch as Partial<DiagnosticFilterState>);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.toggleCluster',
    title: 'ChipInsight: Toggle Graph-RCA Root-Cause Cluster Expansion',
    category: 'ChipInsight',
    handler: (clusterId: unknown) => {
      if (typeof clusterId !== 'string' || !clusterId.trim()) {
        throw new Error('chipinsight.toggleCluster requires a clusterId string');
      }
      toggleCluster(clusterId);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.collapseAllClusters',
    title: 'ChipInsight: Collapse All Graph-RCA Derived Alerts',
    category: 'ChipInsight',
    handler: () => {
      collapseAllClusters();
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.expandAllClusters',
    title: 'ChipInsight: Expand All Graph-RCA Clusters',
    category: 'ChipInsight',
    handler: () => {
      expandAllClusters();
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.scrollTo',
    title: 'ChipInsight: Scroll Findings Viewport',
    category: 'ChipInsight',
    handler: async (nextTop: unknown) => {
      if (typeof nextTop !== 'number' || Number.isNaN(nextTop)) {
        throw new Error('chipinsight.scrollTo requires a numeric scrollTop');
      }
      await handleScroll(nextTop);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.jumpToFinding',
    title: 'ChipInsight: Jump to Diagnostic Source',
    category: 'ChipInsight',
    handler: async (finding: unknown, opts?: unknown) => {
      if (!finding || typeof finding !== 'object') {
        throw new Error('chipinsight.jumpToFinding requires an EvaluatedDiagnostic');
      }
      const preferUpstream = Boolean(
        opts && typeof opts === 'object' && (opts as { preferUpstream?: boolean }).preferUpstream,
      );
      await jumpToFinding(finding as EvaluatedDiagnostic, preferUpstream);
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.selectHierarchyNode',
    title: 'ChipInsight: Select Hierarchy Node',
    category: 'ChipInsight',
    handler: async (hierPath: unknown, opts?: unknown) => {
      if (typeof hierPath !== 'string' || !hierPath.trim()) {
        throw new Error('chipinsight.selectHierarchyNode requires a hierPath string');
      }
      const filterFindings =
        opts && typeof opts === 'object' && 'filterFindings' in opts
          ? Boolean((opts as { filterFindings?: boolean }).filterFindings)
          : true;
      await selectHierarchyNode(hierPath, undefined, filterFindings);
      return getStateSnapshot();
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.addWaiver',
    title: 'ChipInsight: Add Object-Level Waiver',
    category: 'ChipInsight',
    handler: async (entry: unknown, providerId?: unknown) => {
      if (!entry || typeof entry !== 'object') {
        throw new Error('chipinsight.addWaiver requires a WaiverEntry object');
      }
      return addWaiver(
        entry as WaiverEntry,
        typeof providerId === 'string' ? providerId : undefined,
      );
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.removeWaiver',
    title: 'ChipInsight: Remove Object-Level Waiver',
    category: 'ChipInsight',
    handler: async (id: unknown, providerId?: unknown) => {
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('chipinsight.removeWaiver requires a waiver id string');
      }
      return removeWaiver(id, typeof providerId === 'string' ? providerId : undefined);
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.auditWaivers',
    title: 'ChipInsight: Audit Active & Stale Waivers',
    category: 'ChipInsight',
    handler: async (providerId?: unknown) => {
      if (typeof providerId === 'string') {
        selectedWaiverProviderId = providerId;
      }
      await refreshWaivers();
      rerenderWaivers();
      return audit;
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.promoteWaivers',
    title: 'ChipInsight: Promote Waivers to SoC Prefix',
    category: 'ChipInsight',
    handler: async (prefix: unknown, outputPath?: unknown, providerId?: unknown) => {
      if (typeof prefix !== 'string' || !prefix.trim()) {
        throw new Error('chipinsight.promoteWaivers requires a prefix string');
      }
      return promoteWaivers(
        prefix,
        typeof outputPath === 'string' ? outputPath : undefined,
        typeof providerId === 'string' ? providerId : undefined,
      );
    },
  });

  ctx.command.registerCommand({
    id: 'chipinsight.exportSarif',
    title: 'ChipInsight: Export SARIF 2.1.0 Report',
    category: 'ChipInsight',
    handler: async (opts?: unknown) =>
      exportSarif(
        opts && typeof opts === 'object'
          ? (opts as { outputPath?: string; providerId?: string; includeWaived?: boolean })
          : typeof opts === 'string'
            ? { outputPath: opts }
            : undefined,
      ),
  });

  ctx.command.registerCommand({
    id: 'chipinsight.getState',
    title: 'ChipInsight: Get Current Workbench ViewModel',
    category: 'ChipInsight',
    handler: () => getStateSnapshot(),
  });

  // ---------------- Dockview Panels (LIFO auto-disposed on unmount) ----------------

  ctx.layout.registerPanelComponent('chipinsight-review', el => {
    const view = createReview(el, {
      filter: patch => {
        ctx.layout.openPanel(findingsPanel);
        void applyFilter(patch);
      },
      settings: provider => {
        void provider.openSettings?.().catch(error => {
          runStatus = error instanceof Error ? error.message : String(error);
          ctx.get('activity')?.failure('ChipInsight', 'Cannot open analysis settings', error);
          renderReview();
        });
      },
      run: id => {
        void runAnalysis(id).catch(error => ctx.get('activity')?.failure('ChipInsight', 'Analysis failed', error));
      },
      jump: item => { void jumpToFinding(item).catch(reportFailure); },
      inspect,
      waive: item => {
        ctx.layout.openPanel(findingsPanel);
        quickWaiveTarget = item;
        rerenderFindings();
      },
    });
    review = view;
    void refreshSummary();
    return () => {
      if (review !== view) return;
      summaryRequest++;
      review = undefined;
      summary = undefined;
    };
  });

  ctx.layout.registerPanelComponent('chipinsight-findings', (el) => {
    findingsContainer = el;
    rerenderFindings();
    return () => {
      disposeFindingsScaffold(el);
      if (findingsContainer === el) findingsContainer = undefined;
    };
  });

  ctx.layout.registerPanelComponent('chipinsight-hierarchy', (el) => {
    hierarchyContainer = el;
    rerenderHierarchy();
    return () => {
      if (hierarchyContainer === el) hierarchyContainer = undefined;
    };
  });

  ctx.layout.registerPanelComponent('chipinsight-waivers', (el) => {
    waiversContainer = el;
    rerenderWaivers();
    return () => {
      if (waiversContainer === el) waiversContainer = undefined;
    };
  });

  if (config.openPanelsOnStart ?? true) {
    ctx.layout.openPanel(findingsPanel);
    ctx.layout.openPanel(hierarchyPanel);
    ctx.layout.openPanel({
      id: 'vp-chipinsight-waivers',
      title: 'Waivers',
      component: 'chipinsight-waivers',
      location: 'bottom',
    });
  }

  // ---------------- Reactive Bus Subscriptions ----------------

  ctx.on('analysis/providersChanged', () => {
    // Allow the registering plugin to finish installing its optional providers.
    queueMicrotask(() => {
      if (disposed) return;
      const ids = store.getFilter().providerIds;
      if (ids?.some(id => !ctx.diagnostics.listProviders().some(p => p.id === id))) {
        store.setFilter({ providerIds: undefined, ruleId: '', clusterId: '' });
      }
      runStatus = undefined;
      if (review || ctx.get('workspace')?.getActiveSnapshot() || store.getTotalCount()) {
        void refreshAll();
      } else {
        rerenderFindings();
      }
    });
  });

  ctx.on('analysis/progressChanged', renderReview);
  ctx.on('analysis/revisionChanged', (ev) => {
    observedRevisionEvents += 1;
    localRevision = Math.max(localRevision, ev.revision);
    const publishedByRun = running?.providerId === ev.providerId && running.snapshotId === ev.snapshotId;
    if (suppressAutoRefreshDepth === 0 && !publishedByRun) {
      void refreshAll();
    }
  });

  ctx.on('workspace/snapshotChanged', () => {
    store.setFilter({ file: '', hierPrefix: '', clusterId: '' });
    activeHierPath = undefined;
    runStatus = undefined;
    statusMessage = undefined;
    expandedClusterIds.clear();
    scrollTop = 0;
    hierarchyRaw = [];
    hierarchyNotice = undefined;
    hierarchyFilter = '';
    void refreshAll();
  });

  ctx.on('hierarchy/activeInstanceChanged', (inst) => {
    if (activeHierPath !== inst.activeHierPath) {
      activeHierPath = inst.activeHierPath;
      rerenderHierarchy();
    }
  });

  // Initial synchronization upon mount (handles already-active providers cleanly).
  void refreshAll();
}

const ChipInsightPlugin = { name, inject, apply };
export default ChipInsightPlugin;
