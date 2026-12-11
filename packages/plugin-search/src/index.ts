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

export type ReplaceFileResult =
  | { readonly status: 'modified'; readonly path: string; readonly replacements: number }
  | { readonly status: 'unchanged'; readonly path: string }
  | { readonly status: 'failed'; readonly path: string; readonly error: string; readonly retryable: boolean };

export interface ReplaceResponse {
  readonly dry_run: boolean;
  readonly preview_id: string | null;
  readonly retry_preview_id: string | null;
  readonly results: readonly ReplaceFileResult[];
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
  readonly files?: readonly string[];
  readonly max_results?: number;
}

export interface SearchReplaceParams extends SearchQueryParams {
  readonly replacement: string;
  readonly dry_run?: boolean;
  readonly preview_id?: string;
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
  readonly searchBtn: HTMLButtonElement;
  readonly previewBtn: HTMLButtonElement;
  readonly applyBtn: HTMLButtonElement;
  onChange: () => void;
  onSearch: () => void;
  onPreviewReplace: () => void;
  onApplyReplace: () => void;
  onOpenHit: (hit: SearchHit) => void;
}

const scaffolds = new WeakMap<HTMLElement, SearchPanelScaffold>();

function ensureSearchScaffold(
  container: HTMLElement,
  cbs: Pick<SearchPanelScaffold, 'onChange' | 'onSearch' | 'onPreviewReplace' | 'onApplyReplace' | 'onOpenHit'>,
): SearchPanelScaffold {
  const existing = scaffolds.get(container);
  if (existing && existing.root.parentNode === container) {
    existing.onChange = cbs.onChange;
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
  queryInput.setAttribute('aria-label', 'Search query');
  const replaceInput = document.createElement('input');
  replaceInput.placeholder = 'Replace with';
  replaceInput.setAttribute('aria-label', 'Replace with');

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
  summaryEl.setAttribute('role', 'status');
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
    searchBtn,
    previewBtn,
    applyBtn,
    ...cbs,
  };

  form.addEventListener('input', () => scaffold.onChange());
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
  let approval: {
    readonly id: string;
    readonly paths: readonly string[];
    readonly formKey: string;
    readonly retry: boolean;
  } | undefined;
  let busy = false;
  let workspaceRevision = 0;
  let formRevision = 0;
  let lastError: string | undefined;
  let container: HTMLElement | undefined;
  let disposed = false;

  ctx.effect(() => () => {
    disposed = true;
    container = undefined;
  });

  ctx.on('workspace/snapshotChanged', () => {
    workspaceRevision += 1;
    approval = undefined;
    lastReplace = undefined;
    lastResult = undefined;
    lastError = undefined;
    rerender();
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
    lastReplace = undefined;
    approval = undefined;
    const queryRevision = ++formRevision;
    const currentWorkspace = workspaceRevision;
    rerender();
    try {
      const res = await ctx.transport.request<SearchQueryParams, SearchQueryResponse>(
        'host/search.query',
        params,
      );
      if (!disposed && workspaceRevision === currentWorkspace && formRevision === queryRevision) {
        lastResult = res;
        rerender();
      }
      return res;
    } catch (err) {
      if (workspaceRevision === currentWorkspace && formRevision === queryRevision) {
        lastError = err instanceof Error ? err.message : String(err);
        rerender();
      }
      throw err;
    }
  };

  const formKey = (params: SearchReplaceParams): string => JSON.stringify([
    params.query, params.replacement, Boolean(params.regex), Boolean(params.case_sensitive),
    Boolean(params.whole_word), Boolean(params.verilog_only),
  ]);

  const runReplace = async (params: SearchReplaceParams): Promise<ReplaceResponse> => {
    if (busy) throw new Error('A replace operation is already in progress.');
    const dryRun = params.dry_run !== false;
    const checked = approval;
    lastError = undefined;
    busy = true;
    if (dryRun) approval = undefined;
    const currentWorkspace = workspaceRevision;
    const currentForm = formRevision;
    rerender();
    try {
      const request = () => ctx.transport.request<SearchReplaceParams, ReplaceResponse>(
        'host/search.replace', { ...params, dry_run: dryRun },
      );
      let res: ReplaceResponse;
      if (dryRun) {
        res = await request();
      } else {
        if (!checked || checked.id !== params.preview_id) {
          throw new Error('Preview the current replacement before applying it.');
        }
        const editor = ctx.get('editor');
        res = editor ? await editor.withExternalWrites(checked.paths, async () => {
          const value = await request();
          const modifiedPaths = value.results.flatMap((item) => item.status === 'modified' ? [item.path] : []);
          return { value, modifiedPaths };
        }) : await request();
      }
      const sameScope = workspaceRevision === currentWorkspace && formRevision === currentForm;
      if (!disposed && (!dryRun || sameScope)) lastReplace = res;
      if (!disposed && sameScope) {
        const id = dryRun ? res.preview_id : res.retry_preview_id;
        const paths = dryRun ? res.previews.map((item) => item.path) : res.results.flatMap((item) =>
          item.status === 'failed' && item.retryable ? [item.path] : [],
        );
        approval = id && paths.length ? { id, paths, formKey: formKey(params), retry: !dryRun } : undefined;
      }
      return res;
    } catch (err) {
      if (workspaceRevision === currentWorkspace && formRevision === currentForm) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      busy = false;
      rerender();
    }
  };

  const rerender = (): void => {
    if (disposed || !container) return;
    const s = ensureSearchScaffold(container, {
      onChange: () => {
        approval = undefined;
        lastReplace = undefined;
        lastError = undefined;
        formRevision += 1;
        rerender();
      },
      onSearch: () => {
        void runQuery(formParams()).catch(() => {});
      },
      onPreviewReplace: () => {
        void runReplace(formParams()).catch(() => {});
      },
      onApplyReplace: () => {
        if (!approval) return;
        const params = formParams();
        if (formKey(params) !== approval.formKey) return;
        void runReplace({ ...params, dry_run: false, preview_id: approval.id }).catch(() => {});
      },
      onOpenHit: (hit) => {
        void openHit(hit).catch((error: unknown) => {
          lastError = error instanceof Error ? error.message : String(error);
          rerender();
        });
      },
    });
    const formParams = (): SearchReplaceParams => ({
      query: s.queryInput.value,
      replacement: s.replaceInput.value,
      regex: s.regexChk.checked,
      case_sensitive: s.caseChk.checked,
      whole_word: s.wordChk.checked,
      verilog_only: s.hdlChk.checked,
    });
    if (s.queryInput.value !== lastQuery && lastQuery && document.activeElement !== s.queryInput) {
      s.queryInput.value = lastQuery;
    }
    for (const control of [s.queryInput, s.replaceInput, s.regexChk, s.caseChk, s.wordChk, s.hdlChk]) {
      control.disabled = busy;
    }
    s.searchBtn.disabled = busy;
    s.previewBtn.disabled = busy;
    s.applyBtn.disabled = busy || !approval || approval.formKey !== formKey(formParams());
    s.applyBtn.textContent = approval?.retry ? 'Retry Failed Files' : 'Apply Replace';

    if (busy) {
      s.summaryEl.textContent = 'Checking replacement files…';
    } else if (lastError) {
      s.summaryEl.textContent = `Search error: ${lastError}`;
    } else if (lastReplace) {
      const skipped = lastReplace.skipped_unreadable + lastReplace.skipped_binary + lastReplace.skipped_too_large;
      s.summaryEl.textContent = lastReplace.dry_run
        ? `Replace preview: ${lastReplace.total_replacements} match(es) across ${lastReplace.previews.length} file(s)${skipped ? `. ${skipped} file(s) skipped.` : ''}`
        : `Replaced ${lastReplace.total_replacements} match(es) in ${lastReplace.files_modified} file(s). ${lastReplace.results.filter((item) => item.status === 'failed').length} failed.`;
    } else if (lastResult) {
      s.summaryEl.textContent = `${lastResult.total} hit(s) in ${lastResult.summary.files_matched}/${lastResult.summary.files_scanned} file(s) (${lastResult.summary.elapsed_ms}ms)`;
    } else {
      s.summaryEl.textContent = 'Enter a query to search workspace & filelist sources.';
    }

    s.resultsList.innerHTML = '';
    if (lastReplace?.dry_run) {
      for (const preview of lastReplace.previews) {
        const row = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = `${preview.relative_path} (${preview.match_count})`;
        const lines = document.createElement('pre');
        lines.textContent = `− ${preview.sample_before}\n+ ${preview.sample_after}`;
        row.append(title, lines);
        s.resultsList.append(row);
      }
      return;
    }
    if (lastReplace) {
      for (const item of lastReplace.results) {
        const row = document.createElement('li');
        const path = lastReplace.previews.find((preview) => preview.path === item.path)?.relative_path ?? item.path;
        switch (item.status) {
          case 'modified': row.textContent = `${path}: ${item.replacements} replaced`; break;
          case 'unchanged': row.textContent = `${path}: unchanged`; break;
          case 'failed': row.textContent = `${path}: ${item.error}`; break;
        }
        s.resultsList.append(row);
      }
      return;
    }
    for (const hit of lastResult?.hits ?? []) {
      const li = document.createElement('li');
      li.className = 'vp-search-hit';
      li.textContent = `${hit.relative_path}:${hit.line}:${hit.column} — ${hit.text}`;
      li.addEventListener('click', () => s.onOpenHit(hit));
      li.addEventListener('contextmenu', (ev) => {
        const menu = ctx.get('contextMenu');
        if (!menu) return;
        ev.preventDefault();
        ev.stopPropagation();
        const copyText = (txt: string) => {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(txt).catch(() => {});
          }
        };
        menu.show({ x: ev.clientX, y: ev.clientY }, [
          { label: 'Open in Editor', action: () => s.onOpenHit(hit) },
          {
            label: 'Reveal in Files Explorer',
            action: () => void ctx.command.executeCommand('workspace.revealFile', hit.path).catch(() => {}),
          },
          { separator: true },
          { label: 'Copy File Path', action: () => copyText(hit.path) },
          { label: 'Copy Path:Line', action: () => copyText(`${hit.relative_path}:${hit.line}`) },
          { label: 'Copy Matched Line', action: () => copyText(hit.text) },
        ]);
      });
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
