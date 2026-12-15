import type { HostTransport } from '@vplatform/contracts';
import { monaco } from './languages.js';

type Hit = { range: monaco.Range; replacement?: string };
type BufferHit = [number, number, string | null];
const MAX_HITS = 100_000;

// All edits target the live model, including unsaved changes. Keep the scope in a
// tracked decoration so that replacing a match can change the selection length.
export function createSearch(host: HTMLElement, editor: monaco.editor.IStandaloneCodeEditor,
  preview: (before: string, after: string) => void, transport?: HostTransport) {
  const bar = document.createElement('div');
  bar.className = 'vp-inline-search';
  bar.hidden = true;
  const input = (name: string) => {
    const field = document.createElement('textarea');
    field.placeholder = name;
    field.rows = 1;
    field.setAttribute('aria-label', name);
    field.spellcheck = false;
    return field;
  };
  const query = input('Find');
  const replace = input('Replace');
  const button = (text: string, title: string, action: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'vp-btn vp-btn-sm';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.textContent = text;
    b.onclick = action;
    return b;
  };
  const matches = editor.createDecorationsCollection();
  const current = editor.createDecorationsCollection();
  const scope = editor.createDecorationsCollection();
  const count = document.createElement('span');
  count.setAttribute('aria-live', 'polite');
  let hits: Hit[] = [];
  let index = -1;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;
  let editing = false;
  // A search may finish after focus has returned to the editor. Only an explicit
  // find/navigation action may reveal a match or select it when closing.
  let followMatch = false;
  let origin: monaco.Position | undefined;
  let wrap = true;
  const history: string[] = [];
  let historyIndex = 0;
  let draft = '';
  const toggle = (text: string, title: string) => {
    const b = button(text, title, () => {
      b.ariaPressed = String(b.ariaPressed !== 'true');
      refresh();
    });
    b.ariaPressed = 'false';
    return b;
  };
  const sensitive = toggle('Aa', 'Match case');
  const word = toggle('ab', 'Whole word');
  const regex = toggle('.*', 'Regular expression');
  const selection = button('▤', 'Find in selection', () => {
    const range = editor.getSelection();
    if (scope.length) scope.clear();
    else if (range && !range.isEmpty()) scope.set([{ range, options: { className: 'vp-find-scope' } }]);
    selection.ariaPressed = String(!!scope.length);
    refresh();
  });
  selection.ariaPressed = 'false';

  function invalidate() {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
    hits = [];
    index = -1;
    count.textContent = '';
    count.title = '';
    matches.clear();
    current.clear();
  }

  function close(focus = true) {
    remember();
    if (focus && followMatch && hits[index]) editor.setSelection(hits[index]!.range);
    bar.hidden = true;
    invalidate();
    scope.clear();
    selection.ariaPressed = 'false';
    if (focus) editor.focus();
  }

  function highlight() {
    // Avoid creating tens of thousands of model decorations for a short query.
    const visible = hits.length > 3000 ? editor.getVisibleRanges() : undefined;
    const targets = visible ? hits.filter(h => visible.some(v => monaco.Range.areIntersectingOrTouching(v, h.range))) : hits;
    matches.set(targets.map(({ range }) => ({ range, options: {
      className: 'vp-find-match',
      overviewRuler: { color: '#db9c36', position: monaco.editor.OverviewRulerLane.Center },
    } })));
  }

  function show(i: number) {
    index = i;
    const hit = hits[index];
    count.textContent = hit ? (index + 1) + ' / ' + hits.length : hits.length ? 'End of results' : '0 matches';
    current.set(hit ? [{ range: hit.range, options: { className: 'vp-jump-target' } }] : []);
    if (hit && followMatch) editor.revealRangeInCenterIfOutsideViewport(hit.range);
  }

  async function scan(model: monaco.editor.ITextModel, range: monaco.Range): Promise<Hit[]> {
    const re = regex.ariaPressed === 'true';
    const whole = word.ariaPressed === 'true';
    const matchCase = sensitive.ariaPressed === 'true';
    const eol = model.getEOL();
    const needle = query.value.replace(/\n/g, eol);
    const template = replace.value.replace(/\n/g, eol);
    // Keep literal search on Monaco's model. Reuse the exact workspace engine
    // for Unicode word boundaries, regex validation and named capture expansion.
    if ((re || whole) && transport && transport.mode !== 'mock') {
      const text = model.getValueInRange(range);
      const base = model.getOffsetAt(range.getStartPosition());
      const params = { text, query: needle, regex: re, whole_word: whole,
        case_sensitive: matchCase, replacement: re ? template : undefined };
      const results = await transport.request<typeof params, BufferHit[]>('host/search.buffer', params);
      if (model.isDisposed() || editor.getModel() !== model) return [];
      return results.map(([start, end, replacement]) => ({
        range: monaco.Range.fromPositions(model.getPositionAt(base + start), model.getPositionAt(base + end)),
        replacement: replacement ?? undefined,
      }));
    }

    // Standalone preview has no host. Keep ordinary editing and local search available.
    if (re) new RegExp(query.value, 'u');
    const result = model.findMatches(query.value, range, re, matchCase,
      whole ? ' \t~!@#$%^&*()-=+[{]}\\|;:\'",.<>/?' : null, re, MAX_HITS + 1);
    if (result.length > MAX_HITS) throw new Error('Too many matches. Narrow your search.');
    return result.filter(h => !h.range.isEmpty()).map(({ range, matches }) => ({
      range, replacement: matches ? template.replace(/\$(\$|&|\d+|\{\d+\})/g,
        (_, token: string) => token === '$' ? '$' : matches[token === '&' ? 0 : Number(token.replace(/[{}]/g, ''))] ?? '') : undefined,
    }));
  }

  async function search() {
    const model = editor.getModel();
    if (!model || bar.hidden || !query.value) return;
    const scopeRange = scope.getRange(0) ?? model.getFullModelRange();
    const id = generation;
    try {
      const found = scopeRange.isEmpty() ? [] : await scan(model, scopeRange);
      if (generation !== id || model !== editor.getModel()) return;
      hits = found;
      highlight();
      const start = origin;
      const i = hits.findIndex(h => !start || !h.range.getStartPosition().isBefore(start));
      show(i < 0 && wrap && hits.length ? 0 : i);
    } catch (error) {
      if (generation !== id) return;
      count.title = error instanceof Error ? error.message : String(error);
      count.textContent = count.title.toLowerCase().includes('regex') ? 'Invalid regex' : count.title.slice(0, 64);
    }
  }

  function ready() {
    clearTimeout(timer);
    timer = undefined;
    return pending ??= search();
  }

  function refresh(options: { from?: monaco.Position; wrap?: boolean; debounce?: boolean; navigate?: boolean } = {}) {
    if (bar.hidden) return;
    invalidate();
    origin = options.from ?? editor.getSelection()?.getStartPosition();
    wrap = options.wrap ?? true;
    followMatch = options.navigate ?? true;
    if (!query.value) return;
    count.textContent = '…';
    if (options.debounce) timer = setTimeout(ready, 80);
    else void ready();
  }

  function remember() {
    if (query.value && query.value !== history.at(-1)) history.push(query.value);
    if (history.length > 50) history.shift();
    historyIndex = history.length;
    draft = '';
  }

  async function apply(all: boolean, dryRun = false) {
    const id = generation;
    await ready();
    const model = editor.getModel();
    if (id !== generation || !model || !hits.length || (!all && !hits[index])) return;
    remember();
    const literal = replace.value.replace(/\n/g, model.getEOL());
    const edits = (all ? hits : [hits[index]!]).map(({ range, replacement }) => ({
      range, text: replacement ?? literal,
    }));
    if (dryRun) {
      const before = model.getValue();
      let offset = 0;
      const chunks: string[] = [];
      for (const edit of edits) {
        chunks.push(before.slice(offset, model.getOffsetAt(edit.range.getStartPosition())), edit.text);
        offset = model.getOffsetAt(edit.range.getEndPosition());
      }
      preview(before, chunks.join('') + before.slice(offset));
      return;
    }
    const next = model.getOffsetAt(edits[0]!.range.getStartPosition()) + edits[0]!.text.length;
    editing = true;
    try {
      editor.pushUndoStop();
      editor.executeEdits('vedit.replace', edits);
      editor.pushUndoStop();
    } finally {
      editing = false;
    }
    // Don't wrap into freshly inserted matches (e.g. x -> xx).
    refresh({ from: model.getPositionAt(next), wrap: false });
  }

  async function move(delta: number) {
    if (bar.hidden) {
      if (!query.value) { open(false); return; }
      bar.hidden = false;
      row.hidden = true;
      refresh();
    }
    const id = generation;
    await ready();
    if (id !== generation || !hits.length) return;
    remember();
    const caret = !followMatch && editor.getSelection()?.getStartPosition();
    followMatch = true;
    if (caret) {
      const next = hits.findIndex(h => !h.range.getStartPosition().isBefore(caret));
      const start = next < 0 ? 0 : next;
      show(delta < 0 ? (start + hits.length - 1) % hits.length : start);
      return;
    }
    const from = index < 0 && delta < 0 ? 0 : index;
    show((from + delta + hits.length) % hits.length);
  }

  function open(withReplace: boolean) {
    const model = editor.getModel();
    const range = editor.getSelection();
    if (!model || !range) return;
    const seed = model.getValueInRange(range) || model.getWordAtPosition(range.getPosition())?.word;
    if (seed) {
      query.value = seed;
      regex.ariaPressed = 'false';
      word.ariaPressed = 'false';
    }
    bar.hidden = false;
    row.hidden = !withReplace;
    refresh();
    query.focus();
    query.select();
  }

  const row = document.createElement('div');
  row.append(replace, button('Replace', 'Replace current', () => apply(false)),
    button('Preview', 'Preview all replacements', () => apply(true, true)),
    button('All', 'Replace all', () => apply(true)));
  const first = document.createElement('div');
  first.append(button('▸', 'Toggle replace', () => { row.hidden = !row.hidden; }), query, sensitive, word, regex,
    selection, count, button('↑', 'Previous', () => move(-1)), button('↓', 'Next', () => move(1)), button('×', 'Close', close));
  bar.append(first, row);
  host.append(bar);
  query.oninput = () => {
    historyIndex = history.length;
    refresh({ debounce: true });
  };
  replace.oninput = () => {
    if (regex.ariaPressed === 'true') refresh({
      from: hits[index]?.range.getStartPosition() ?? origin, wrap, debounce: true, navigate: followMatch,
    });
  };
  bar.onkeydown = ev => {
    if (ev.isComposing) return;
    ev.stopPropagation();
    if (ev.key === 'Escape') close();
    else if (ev.key === 'F3' || (ev.key === 'Enter' && !ev.altKey)) {
      ev.preventDefault();
      if (ev.key === 'Enter' && ev.target === replace) void apply(false);
      else void move(ev.shiftKey ? -1 : 1);
    } else if ((ev.ctrlKey || ev.metaKey) && ['h', 'f'].includes(ev.key.toLowerCase())) {
      ev.preventDefault();
      row.hidden = ev.key.toLowerCase() === 'f';
      const field = row.hidden ? query : replace;
      field.focus();
      field.select();
    } else if (ev.target === query && ['ArrowUp', 'ArrowDown'].includes(ev.key) && history.length &&
      (!query.value.includes('\n') || ev.altKey)) {
      ev.preventDefault();
      if (historyIndex === history.length) draft = query.value;
      historyIndex = Math.max(0, Math.min(history.length, historyIndex + (ev.key === 'ArrowUp' ? -1 : 1)));
      query.value = history[historyIndex] ?? draft;
      refresh();
    }
  };
  editor.onDidScrollChange(() => { if (hits.length > 3000) highlight(); });
  const resumeEditing = () => { followMatch = false; };
  editor.onDidFocusEditorText(resumeEditing);
  editor.onDidChangeCursorSelection(resumeEditing);
  editor.onDidChangeModelContent(() => {
    if (!editing) refresh({ debounce: true, navigate: false });
  });
  editor.onDidChangeModel(() => { if (!bar.hidden) close(false); });
  editor.onDidDispose(invalidate);
  return { move, close, open, get visible() { return !bar.hidden; } };
}
