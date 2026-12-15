import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

// Exercise the actual search controller with Monaco's range implementation,
// leaving the browser-only worker, theme, and CSS initialization out of Node.
const result = await build({
  stdin: {
    contents: "export { createSearch } from './dist/find.js'; export { monaco } from './dist/languages.js';",
    resolveDir: new URL('../', import.meta.url).pathname,
  },
  format: 'esm', write: false, bundle: true, plugins: [{
    name: 'headless-monaco',
    setup(build) {
      build.onLoad({ filter: /\/dist\/languages\.js$/ }, () => ({
        resolveDir: new URL('../', import.meta.url).pathname,
        contents: `import { Range } from 'monaco-editor/esm/vs/editor/common/core/range.js';
          import { Selection } from 'monaco-editor/esm/vs/editor/common/core/selection.js';
          export const monaco = { Range, Selection, editor: { OverviewRulerLane: { Center: 2 } } };`,
      }));
    },
  }],
});
const { createSearch, monaco } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(text, selected, transport) {
  const controls = new Map();
  const element = () => ({
    value: '', children: [], focus() {}, select() {},
    setAttribute(k, v) { if (k === 'aria-label') controls.set(v, this); },
    append(...children) { this.children.push(...children); },
  });
  const host = element();
  const pos = offset => {
    const lines = text.slice(0, offset).split('\n');
    return { lineNumber: lines.length, column: lines.at(-1).length + 1 };
  };
  const offset = p => text.split('\n').slice(0, p.lineNumber - 1).join('\n').length + (p.lineNumber > 1 ? 1 : 0) + p.column - 1;
  const range = (a, b) => monaco.Range.fromPositions(pos(a), pos(b));
  let selection = range(...selected);
  const model = {
    getFullModelRange: () => range(0, text.length), getEOL: () => '\n',
    getValue: () => text, getPositionAt: pos, getOffsetAt: offset, isDisposed: () => false,
    getValueInRange: r => text.slice(offset(r.getStartPosition()), offset(r.getEndPosition())),
    findMatches(q, r) {
      const result = [];
      let from = offset(r.getStartPosition());
      while ((from = text.indexOf(q, from)) >= 0 && from + q.length <= offset(r.getEndPosition())) {
        result.push({ range: range(from, from + q.length) });
        from += q.length;
      }
      return result;
    },
  };
  let changed;
  let preview;
  const editor = {
    getModel: () => model,
    getSelection: () => monaco.Selection.fromRange(selection),
    setSelection: r => { selection = r; },
    createDecorationsCollection: () => ({
      rows: [], set(rows) { this.rows = rows; }, clear() { this.rows = []; },
      get length() { return this.rows.length; }, getRange(i) { return this.rows[i]?.range; },
    }),
    onDidChangeModelContent(cb) { changed = cb; },
    onDidScrollChange() {}, onDidDispose() {}, onDidChangeModel() {},
    focus() {}, pushUndoStop() {}, revealRangeInCenterIfOutsideViewport() {},
    executeEdits(_, edits) {
      for (const edit of edits.toReversed()) {
        text = text.slice(0, offset(edit.range.getStartPosition())) + edit.text + text.slice(offset(edit.range.getEndPosition()));
      }
      changed();
    },
  };
  globalThis.document = { createElement: element };
  const search = createSearch(host, editor, (before, after) => { preview = [before, after]; }, transport);
  delete globalThis.document;
  const bar = host.children[0];
  const input = (name, value) => { const el = controls.get(name); el.value = value; el.oninput?.(); };
  const key = (key, shiftKey = false) => bar.onkeydown({ key, shiftKey, target: controls.get('Find'),
    preventDefault() {}, stopPropagation() {} });
  return { search, key, model, controls, input, click: name => controls.get(name).onclick(),
    preview: () => preview, count: () => bar.children[0].children[6].textContent };
}

test('Ctrl+F seeds a multiline selection. F3 wraps and resumes after closing the bar', async () => {
  const f = fixture('a\nb\na\nb', [0, 3]);
  f.search.open(false);
  await tick();
  assert.equal(f.controls.get('Find').value, 'a\nb');
  assert.equal(f.count(), '1 / 2');
  f.key('F3');
  await tick();
  assert.equal(f.count(), '2 / 2');
  f.key('Escape');
  await f.search.move(1);
  assert.equal(f.count(), '1 / 2');
  await f.search.move(-1);
  assert.equal(f.count(), '2 / 2');
});

test('replacing x with xx advances beyond inserted matches and does not loop at EOF', async () => {
  const f = fixture('x x', [0, 1]);
  f.search.open(true);
  f.input('Replace', 'xx');
  await f.click('Preview all replacements');
  assert.deepEqual(f.preview(), ['x x', 'xx xx']);
  assert.equal(f.model.getValue(), 'x x');
  await f.click('Replace current');
  assert.equal(f.model.getValue(), 'xx x');
  await f.click('Replace current');
  await f.click('Replace current');
  assert.equal(f.model.getValue(), 'xx xx');
  assert.equal(f.count(), 'End of results');
  f.input('Find', 'pending');
  f.key('ArrowUp');
  assert.equal(f.controls.get('Find').value, 'x');
  f.key('ArrowDown');
  assert.equal(f.controls.get('Find').value, 'pending');
});

test('scoped host regex preview uses live selected text and correct offsets. Discard stale responses', async () => {
  const requests = [];
  const f = fixture('中文 out1 out2', [3, 7], {
    mode: 'micro-client-stdio',
    request(method, params) {
      assert.equal(method, 'host/search.buffer');
      return new Promise(resolve => requests.push({ params, resolve }));
    },
  });
  f.search.open(true);
  f.click('Find in selection');
  f.click('Regular expression');
  f.input('Find', 'out(\\d)');
  f.input('Replace', 'in$1');
  const preview = f.click('Preview all replacements');
  assert.deepEqual(requests.at(-1).params, { text: 'out1', query: 'out(\\d)', regex: true,
    whole_word: false, case_sensitive: false, replacement: 'in$1' });
  requests.at(-1).resolve([[0, 4, 'in1']]);
  await preview;
  requests[0].resolve([]);
  await tick();
  assert.deepEqual(f.preview(), ['中文 out1 out2', '中文 in1 out2']);
  assert.equal(f.count(), '1 / 1');
  assert.equal(f.model.getValue(), '中文 out1 out2');
});
