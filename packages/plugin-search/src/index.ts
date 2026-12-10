import type { Context } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';

export const name = 'vp-plugin-search';
export const inject = ['transport', 'layout', 'command'] as const;

export interface SearchHit {
  readonly path: string;
  readonly relative_path: string;
  readonly line: number;
  readonly column: number;
  readonly end_column: number;
  readonly match_length: number;
  readonly byte_start_col: number;
  readonly byte_end_col: number;
  readonly text: string;
}

export interface SearchSummary {
  readonly files_scanned: number;
  readonly files_matched: number;
  readonly hit_count: number;
  readonly skipped_binary: number;
  readonly skipped_too_large: number;
  readonly skipped_unreadable: number;
  readonly truncated: boolean;
  readonly timed_out: boolean;
  readonly elapsed_ms: number;
}

export interface SearchQueryResponse {
  readonly total: number;
  readonly offset: number;
  readonly hits: SearchHit[];
  readonly summary: SearchSummary;
}

export interface ReplaceFilePreview {
  readonly path: string;
  readonly relative_path: string;
  readonly match_count: number;
  readonly sample_before: string;
  readonly sample_after: string;
}

export interface ReplaceResponse {
  readonly dry_run: boolean;
  readonly files_modified: number;
  readonly total_replacements: number;
  readonly previews: ReplaceFilePreview[];
  readonly skipped_unreadable: number;
  readonly skipped_binary: number;
  readonly skipped_too_large: number;
}

export interface SearchQueryParams {
  readonly root?: string;
  readonly query: string;
  readonly case_sensitive?: boolean;
  readonly whole_word?: boolean;
  readonly regex?: boolean;
  readonly verilog_only?: boolean;
  readonly all_matches?: boolean;
  readonly extensions?: string[];
  readonly include_filelist?: boolean;
  readonly offset?: number;
  readonly limit?: number;
}

export interface SearchReplaceParams extends SearchQueryParams {
  readonly replacement: string;
  readonly dry_run?: boolean;
  readonly expected_total_matches?: number;
}

export interface SearchPluginConfig {
  readonly openPanelOnStart?: boolean;
}

interface SearchPanelScaffold {
  readonly root: HTMLElement;
  readonly queryInput: HTMLInputElement;
  readonly replaceInput: HTMLInputElement;
  readonly regexChk: HTMLInputElement;
  readonly caseChk: HTMLInputElement;
  readonly wordChk: HTMLInputElement;
  readonly hdlChk: HTMLInputElement;
  readonly summaryEl: HTMLElement;
  readonly resultsList: HTMLElement;
  onSearch: () => void;
  onPreviewReplace: () => void;
  onApplyReplace: () => void;
  onOpenHit: (hit: SearchHit) => void;
}

const scaffolds = new WeakMap<HTMLElement, SearchPanelScaffold>();

function ensureSearchScaffold(
  container: HTMLElement,
  cbs: Pick<SearchPanelScaffold, 'onSearch' | 'onPreviewReplace' | 'onApplyReplace' | 'onOpenHit'>,
): SearchPanelScaffold {
  const existing = scaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.onSearch = cbs.onSearch;
    existing.onPreviewReplace = cbs.onPreviewReplace;
    existing.onApplyReplace = cbs.onApplyReplace;
    existing.onOpenHit = cbs.onOpenHit;
    return existing;
  }

  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'vp-search-panel';

  const form = document.createElement('div');
  form.className = 'vp-search-controls';
  const queryInput = document.createElement('input');
  queryInput.placeholder = 'Search query (RE2)';
  const replaceInput = document.createElement('input');
  replaceInput.placeholder = 'Replace with';

  const mkToggle = (label: string) => {
    const lbl = document.createElement('label');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    const txt = document.createElement('span');
    txt.textContent = ` ${label}`;
    lbl.append(chk, txt);
    return { lbl, chk };
  };
  const { lbl: regexLbl, chk: regexChk } = mkToggle('Regex');
  const { lbl: caseLbl, chk: caseChk } = mkToggle('Case');
  const { lbl: wordLbl, chk: wordChk } = mkToggle('Word');
  const { lbl: hdlLbl, chk: hdlChk } = mkToggle('HDL Only');

  const searchBtn = document.createElement('button');
  searchBtn.textContent = 'Search';
  const previewBtn = document.createElement('button');
  previewBtn.textContent = 'Preview Replace';
  const applyBtn = document.createElement('button');
  applyBtn.textContent = 'Apply Replace';

  form.append(
    queryInput,
    replaceInput,
    regexLbl,
    caseLbl,
    wordLbl,
    hdlLbl,
    searchBtn,
    previewBtn,
    applyBtn,
  );

  const summaryEl = document.createElement('div');
  summaryEl.className = 'vp-search-summary';
  const resultsList = document.createElement('ul');
  resultsList.className = 'vp-search-results';

  root.append(form, summaryEl, resultsList);
  container.append(root);

  const scaffold: SearchPanelScaffold = {
    root,
    queryInput,
    replaceInput,
    regexChk,
    caseChk,
    wordChk,
    hdlChk,
    summaryEl,
    resultsList,
    ...cbs,
  };

  searchBtn.addEventListener('click', () => scaffold.onSearch());
  previewBtn.addEventListener('click', () => scaffold.onPreviewReplace());
  applyBtn.addEventListener('click', () => scaffold.onApplyReplace());

  scaffolds.set(container, scaffold);
  return scaffold;
}

/**
 * Built-in zero-privilege Workspace Search & Verified Replace plugin.
 * Routes all file scanning and atomic replacement through `vplatform-host` (`vp-search`).
 */
export function apply(ctx: Context, config: SearchPluginConfig = {}): void {
  let lastQuery = '';
  let lastResult: SearchQueryResponse | undefined;
  let lastReplace: ReplaceResponse | undefined;
  let lastPreviewKey: string | undefined;
  let lastError: string | undefined;
  let container: HTMLElement | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    container = undefined;
  });

  const openHit = async (hit: SearchHit): Promise<void> => {
    const span = createSourceSpan1Based({
      file: hit.path,
      start_line: hit.line,
      start_col: hit.byte_start_col,
      end_line: hit.line,
      end_col: hit.byte_end_col,
    });
    const editor = ctx.get('editor');
    if (editor) {
      await editor.openSpan(span, { focus: true, highlight: true });
    } else {
      await ctx.command.executeCommand('editor.openSpan', span).catch(() => {});
    }
  };

  const runQuery = async (params: SearchQueryParams): Promise<SearchQueryResponse> => {
    lastQuery = params.query;
    lastError = undefined;
    try {
      const res = await ctx.transport.request<SearchQueryParams, SearchQueryResponse>(
        'host/search.query',
        params,
      );
      if (!disposed) {
        lastResult = res;
        rerender();
      }
      return res;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      rerender();
      throw err;
    }
  };

  const runReplace = async (params: SearchReplaceParams): Promise<ReplaceResponse> => {
    lastError = undefined;
    try {
      const res = await ctx.transport.request<SearchReplaceParams, ReplaceResponse>(
        'host/search.replace',
        {
          ...params,
          dry_run: params.dry_run ?? true,
        },
      );
      if (!disposed) {
        lastReplace = res;
        lastPreviewKey = res.dry_run
          ? JSON.stringify([
              params.query,
              params.replacement,
              Boolean(params.regex),
              Boolean(params.case_sensitive),
              Boolean(params.whole_word),
              Boolean(params.verilog_only),
            ])
          : undefined;
        rerender();
      }
      return res;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      rerender();
      throw err;
    }
  };

  const rerender = (): void => {
    if (disposed || !container) return;
    const s = ensureSearchScaffold(container, {
      onSearch: () => {
        void runQuery({
          query: s.queryInput.value,
          regex: s.regexChk.checked,
          case_sensitive: s.caseChk.checked,
          whole_word: s.wordChk.checked,
          verilog_only: s.hdlChk.checked,
        }).catch(() => {});
      },
      onPreviewReplace: () => {
        void runReplace({
          query: s.queryInput.value,
          replacement: s.replaceInput.value,
          regex: s.regexChk.checked,
          case_sensitive: s.caseChk.checked,
          whole_word: s.wordChk.checked,
          verilog_only: s.hdlChk.checked,
          dry_run: true,
        }).catch(() => {});
      },
      onApplyReplace: () => {
        const curKey = JSON.stringify([
          s.queryInput.value,
          s.replaceInput.value,
          s.regexChk.checked,
          s.caseChk.checked,
          s.wordChk.checked,
          s.hdlChk.checked,
        ]);
        void runReplace({
          query: s.queryInput.value,
          replacement: s.replaceInput.value,
          regex: s.regexChk.checked,
          case_sensitive: s.caseChk.checked,
          whole_word: s.wordChk.checked,
          verilog_only: s.hdlChk.checked,
          dry_run: false,
          expected_total_matches:
            lastReplace?.dry_run && lastPreviewKey === curKey
              ? lastReplace.total_replacements
              : undefined,
        }).catch(() => {});
      },
      onOpenHit: (hit) => {
        void openHit(hit);
      },
    });

    if (lastError) {
      s.summaryEl.textContent = `Search error: ${lastError}`;
    } else if (lastReplace) {
      s.summaryEl.textContent = lastReplace.dry_run
        ? `Replace preview: ${lastReplace.total_replacements} match(es) across ${lastReplace.previews.length} file(s)`
        : `Replaced ${lastReplace.total_replacements} match(es) in ${lastReplace.files_modified} file(s)`;
    } else if (lastResult) {
      s.summaryEl.textContent = `${lastResult.total} hit(s) in ${lastResult.summary.files_matched}/${lastResult.summary.files_scanned} file(s) (${lastResult.summary.elapsed_ms}ms)`;
    } else {
      s.summaryEl.textContent = 'Enter a query to search workspace & filelist sources.';
    }

    s.resultsList.innerHTML = '';
    for (const hit of lastResult?.hits ?? []) {
      const li = document.createElement('li');
      li.className = 'vp-search-hit';
      li.textContent = `${hit.relative_path}:${hit.line}:${hit.column} — ${hit.text}`;
      li.addEventListener('click', () => s.onOpenHit(hit));
      s.resultsList.append(li);
    }
  };

  ctx.command.registerCommand({
    id: 'search.query',
    title: 'Search: Find Across Workspace & Filelist',
    category: 'Search',
    keybinding: 'Ctrl+Shift+F',
    handler: async (params: unknown) => {
      if (typeof params === 'string') {
        return runQuery({ query: params });
      }
      if (!params || typeof params !== 'object') {
        throw new Error('search.query requires a query string or SearchQueryParams object');
      }
      return runQuery(params as SearchQueryParams);
    },
  });

  ctx.command.registerCommand({
    id: 'search.replace',
    title: 'Search: Preview or Apply Verified Replace',
    category: 'Search',
    handler: async (params: unknown) => {
      if (!params || typeof params !== 'object') {
        throw new Error('search.replace requires a SearchReplaceParams object');
      }
      return runReplace(params as SearchReplaceParams);
    },
  });

  ctx.command.registerCommand({
    id: 'search.openHit',
    title: 'Search: Jump to Search Hit',
    category: 'Search',
    handler: async (hit: unknown) => {
      if (!hit || typeof hit !== 'object') {
        throw new Error('search.openHit requires a SearchHit');
      }
      await openHit(hit as SearchHit);
    },
  });

  ctx.command.registerCommand({
    id: 'search.getState',
    title: 'Search: Get Current Search State',
    category: 'Search',
    handler: () => ({
      lastQuery,
      lastResult,
      lastReplace,
      lastError,
    }),
  });

  ctx.layout.registerPanelComponent('search-panel', (el) => {
    container = el;
    rerender();
    return () => {
      if (container === el) container = undefined;
    };
  });

  if (config.openPanelOnStart ?? false) {
    ctx.layout.openPanel({
      id: 'vp-search-panel',
      title: 'Search',
      component: 'search-panel',
      location: 'left',
    });
  }
}

const SearchPlugin = { name, inject, apply };
export default SearchPlugin;
