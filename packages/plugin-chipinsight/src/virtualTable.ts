import type {
  DiagSeverity,
  DiagnosticPageQuery,
  EvaluatedDiagnostic,
} from '@vplatform/contracts';

export interface VirtualWindowInput {
  readonly totalCount: number;
  readonly scrollTop: number;
  readonly viewportHeight: number;
  readonly rowHeight: number;
  readonly overscan?: number;
}

export interface VirtualWindow {
  readonly totalCount: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly visibleCount: number;
  readonly totalHeightPx: number;
  readonly offsetY: number;
  readonly rowHeight: number;
}

export interface DiagnosticFilterState {
  readonly providerIds?: string[];
  readonly includeWaived: boolean;
  readonly ruleId: string;
  readonly hierPrefix: string;
  readonly file?: string;
  readonly clusterId: string;
  readonly severity: DiagSeverity | 'All';
  readonly groupByCluster: boolean;
}

export const DEFAULT_DIAGNOSTIC_FILTER: DiagnosticFilterState = {
  includeWaived: false,
  ruleId: '',
  hierPrefix: '',
  file: '',
  clusterId: '',
  severity: 'All',
  groupByCluster: false,
};

/**
 * Pure O(1) virtual viewport slice calculation.
 * Guarantees constant DOM row count regardless of whether `totalCount` is 10 or 100,000+.
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow {
  const rowHeight = Math.max(1, Math.floor(input.rowHeight));
  const totalCount = Math.max(0, Math.floor(input.totalCount));
  const viewportHeight = Math.max(0, input.viewportHeight);
  const overscan = Math.max(0, Math.floor(input.overscan ?? 6));

  if (totalCount === 0) {
    return {
      totalCount: 0,
      startIndex: 0,
      endIndex: 0,
      visibleCount: 0,
      totalHeightPx: 0,
      offsetY: 0,
      rowHeight,
    };
  }

  const totalHeightPx = totalCount * rowHeight;
  const maxScrollTop = Math.max(0, totalHeightPx - viewportHeight);
  const clampedScrollTop = Math.max(0, Math.min(input.scrollTop, maxScrollTop));

  const firstVisible = Math.floor(clampedScrollTop / rowHeight);
  const rowsInViewport = Math.max(1, Math.ceil(viewportHeight / rowHeight) + 1);

  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(totalCount, firstVisible + rowsInViewport + overscan);

  return {
    totalCount,
    startIndex,
    endIndex,
    visibleCount: Math.max(0, endIndex - startIndex),
    totalHeightPx,
    offsetY: startIndex * rowHeight,
    rowHeight,
  };
}

export type DiagnosticPageFetcher = (
  query: DiagnosticPageQuery,
) => Promise<{ total: number; items: EvaluatedDiagnostic[] }>;

export interface VirtualDiagnosticStoreOptions {
  readonly pageSize?: number;
  readonly maxCachedPages?: number;
}

/**
 * Bounded LRU paged diagnostic backing store for 100k+ virtualized tables.
 *
 * - Never materializes all findings into RAM (at most `maxCachedPages * pageSize` items).
 * - Deduplicates concurrent page requests and drops stale out-of-order responses via generation tags.
 */
export class VirtualDiagnosticStore {
  readonly pageSize: number;
  readonly maxCachedPages: number;
  private readonly fetcher: DiagnosticPageFetcher;
  private readonly pageCache = new Map<number, EvaluatedDiagnostic[]>();
  private readonly inFlight = new Map<number, Promise<void>>();
  private filter: DiagnosticFilterState = { ...DEFAULT_DIAGNOSTIC_FILTER };
  private generation = 0;
  private serverTotal = 0;
  private filteredItems: EvaluatedDiagnostic[] | undefined;
  private filteredLoadPromise: Promise<void> | undefined;

  constructor(fetcher: DiagnosticPageFetcher, opts: VirtualDiagnosticStoreOptions = {}) {
    this.fetcher = fetcher;
    this.pageSize = Math.max(1, opts.pageSize ?? 200);
    this.maxCachedPages = Math.max(2, opts.maxCachedPages ?? 25);
  }

  getFilter(): DiagnosticFilterState {
    return this.filter;
  }

  getGeneration(): number {
    return this.generation;
  }

  needsClientIndex(): boolean {
    return this.filter.severity !== 'All' || this.filter.groupByCluster ||
      Boolean(this.filter.file || this.filter.clusterId.trim());
  }

  getClientFilteredItems(): ReadonlyArray<EvaluatedDiagnostic> {
    return this.filteredItems ?? [];
  }

  getTotalCount(): number {
    if (this.needsClientIndex()) {
      return this.filteredItems?.length ?? 0;
    }
    return this.serverTotal;
  }

  getServerTotal(): number {
    return this.serverTotal;
  }

  getCachedPageCount(): number {
    return this.pageCache.size;
  }

  setFilter(patch: Partial<DiagnosticFilterState>): void {
    this.filter = { ...this.filter, ...patch };
    this.serverTotal = 0;
    this.invalidate();
  }

  invalidate(): void {
    this.generation += 1;
    this.pageCache.clear();
    this.inFlight.clear();
    this.filteredItems = undefined;
    this.filteredLoadPromise = undefined;
  }

  private buildQuery(offset: number, limit: number): DiagnosticPageQuery {
    return {
      providerIds:
        this.filter.providerIds && this.filter.providerIds.length > 0
          ? this.filter.providerIds
          : undefined,
      include_waived: this.filter.includeWaived,
      rule_id: this.filter.ruleId.trim() || undefined,
      hier_prefix: this.filter.hierPrefix.trim() || undefined,
      cluster_id: this.filter.clusterId.trim() || undefined,
      offset,
      limit,
    };
  }

  private putPage(pageIdx: number, items: EvaluatedDiagnostic[]): void {
    if (this.pageCache.has(pageIdx)) {
      this.pageCache.delete(pageIdx);
    }
    this.pageCache.set(pageIdx, items);
    while (this.pageCache.size > this.maxCachedPages) {
      const oldestKey = this.pageCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.pageCache.delete(oldestKey);
    }
  }

  private fetchPage(pageIdx: number): Promise<void> {
    if (this.pageCache.has(pageIdx)) {
      // Refresh LRU order.
      const existing = this.pageCache.get(pageIdx)!;
      this.pageCache.delete(pageIdx);
      this.pageCache.set(pageIdx, existing);
      return Promise.resolve();
    }
    const pending = this.inFlight.get(pageIdx);
    if (pending) return pending;

    const gen = this.generation;
    const offset = pageIdx * this.pageSize;
    const promise = this.fetcher(this.buildQuery(offset, this.pageSize))
      .then((res) => {
        if (gen !== this.generation) return;
        this.serverTotal = Math.max(0, res.total);
        this.putPage(pageIdx, res.items);
      })
      .finally(() => {
        if (gen === this.generation) {
          this.inFlight.delete(pageIdx);
        }
      });

    this.inFlight.set(pageIdx, promise);
    return promise;
  }

  /**
   * Builds a contiguous client-side filtered list whenever a severity filter is active
   * (since neutral `DiagnosticPageQuery` does not require providers to filter by severity),
   * guaranteeing exact filtered `total` and contiguous virtual row indices.
   */
  private ensureFilteredIndexLoaded(): Promise<void> {
    if (this.filteredItems !== undefined) {
      return Promise.resolve();
    }
    if (this.filteredLoadPromise) {
      return this.filteredLoadPromise;
    }

    const gen = this.generation;
    const { severity, file, clusterId } = this.filter;
    const batchSize = Math.max(this.pageSize, 1000);
    const promise = (async () => {
      const matched: EvaluatedDiagnostic[] = [];
      let offset = 0;
      let total = 0;
      while (true) {
        const res = await this.fetcher(this.buildQuery(offset, batchSize));
        if (gen !== this.generation) return;
        total = Math.max(0, res.total);
        for (const item of res.items) {
          if ((!file || item.span.file === file) &&
              (!clusterId.trim() || item.cluster_id === clusterId.trim()) &&
              (severity === 'All' || item.severity === severity)) {
            matched.push(item);
          }
        }
        offset += res.items.length;
        if (res.items.length === 0 || offset >= total) break;
      }
      if (gen === this.generation) {
        this.serverTotal = total;
        this.filteredItems = matched;
      }
    })().finally(() => {
      if (gen === this.generation) {
        this.filteredLoadPromise = undefined;
      }
    });

    this.filteredLoadPromise = promise;
    return promise;
  }

  /**
   * Loads page 0 (to learn `total`) and any pages overlapping `[startIndex, endIndex)`.
   */
  async ensureRangeLoaded(startIndex: number, endIndex: number): Promise<void> {
    if (this.needsClientIndex()) {
      await this.ensureFilteredIndexLoaded();
      return;
    }

    const start = Math.max(0, Math.floor(startIndex));
    const end = Math.max(start, Math.floor(endIndex));

    if (!this.pageCache.has(0) && this.serverTotal === 0) {
      await this.fetchPage(0);
    }
    if (this.getTotalCount() === 0) return;

    const clampedEnd = Math.min(end, this.getTotalCount());
    if (clampedEnd <= start) return;

    const firstPage = Math.floor(start / this.pageSize);
    const lastPage = Math.floor((clampedEnd - 1) / this.pageSize);
    const promises: Promise<void>[] = [];
    for (let p = firstPage; p <= lastPage; p += 1) {
      promises.push(this.fetchPage(p));
    }
    await Promise.all(promises);
  }

  /**
   * O(1) lookup for a row index in the virtual table.
   * Returns `undefined` if its page has not loaded yet.
   */
  getRow(index: number): EvaluatedDiagnostic | undefined {
    if (index < 0) return undefined;
    if (this.needsClientIndex()) {
      return this.filteredItems?.[index];
    }
    const pageIdx = Math.floor(index / this.pageSize);
    const page = this.pageCache.get(pageIdx);
    if (!page) return undefined;
    return page[index - pageIdx * this.pageSize];
  }

  /**
   * Returns contiguous visible rows in `[startIndex, endIndex)`.
   * Uncached pages emit `{ index, item: undefined }` so the renderer can show a loading placeholder.
   */
  getLoadedRowsInRange(startIndex: number, endIndex: number): Array<{
    readonly index: number;
    readonly item: EvaluatedDiagnostic | undefined;
  }> {
    const out: Array<{ readonly index: number; readonly item: EvaluatedDiagnostic | undefined }> = [];
    if (this.needsClientIndex()) {
      if (this.filteredItems === undefined) return out;
      const limit = Math.min(endIndex, this.filteredItems.length);
      for (let idx = startIndex; idx < limit; idx += 1) {
        out.push({ index: idx, item: this.filteredItems[idx] });
      }
      return out;
    }

    for (let idx = startIndex; idx < endIndex; idx += 1) {
      const pageIdx = Math.floor(idx / this.pageSize);
      const page = this.pageCache.get(pageIdx);
      if (!page) {
        out.push({ index: idx, item: undefined });
        continue;
      }
      const item = page[idx - pageIdx * this.pageSize];
      if (!item) continue;
      out.push({ index: idx, item });
    }
    return out;
  }
}
