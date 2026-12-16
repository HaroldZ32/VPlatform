import assert from 'node:assert/strict';
import test from 'node:test';
import { traceSignal } from '../dist/trace.js';

const doc = {
  languageId: 'systemverilog',
  uri: 'file:///demo.sv',
  text: 'leaf u_child(.a(data_in), .b(signal$1)); // data_in',
};

test('signal tracing uses the chosen instance, distinguishes the child port and retains source locations', async () => {
  const requests = [];
  const span = { file: '/demo.sv', start_line: 1 };
  const hierarchy = {
    getActiveInstance: () => ({ activeHierPath: 'top.u_sub', moduleName: 'sub' }),
    async traceSignal(query) {
      requests.push(query);
      return { instancePaths: ['top.u_sub'], edges: [{ from: 'a', to: 'b', kind: 'CombAssign', span }] };
    },
  };
  const ctx = { get: key => key === 'hierarchy' ? hierarchy : undefined };
  for (const [text, expected] of [['.a', 'u_child.a'], ['data_in', 'data_in'], ['signal$1', 'signal$1']]) {
    const query = await traceSignal(ctx, doc, { line: 0, character: doc.text.indexOf(text) + 1 }, 'loads', 'sub');
    assert.deepEqual(requests.at(-1), { moduleName: 'sub', direction: 'loads', instancePath: 'top.u_sub', signal: expected });
    assert.equal(query.results[0].span, span);
  }
  await traceSignal(ctx, doc, { line: 0, character: doc.text.lastIndexOf('data_in') + 1 }, 'loads', 'sub');
  assert.equal(requests.length, 3, 'comments never generate signal queries');
  await traceSignal(ctx, doc, { line: 0, character: 17 }, 'drivers', 'other');
  assert.equal(requests.at(-1).instancePath, undefined);
});

test('standard LSP fallback distinguishes reads from writes and ignores untyped references', async () => {
  const pos = { line: 0, character: 17 };
  const lsp = {
    getActiveServer: () => ({}),
    async request(language, method, params) {
      assert.equal(language, doc.languageId);
      assert.equal(method, 'textDocument/documentHighlight');
      assert.deepEqual(params, { textDocument: { uri: doc.uri }, position: pos });
      return [1, 2, 3].map(kind => ({
        kind, range: { start: { line: kind, character: 0 }, end: { line: kind, character: 5 } },
      }));
    },
  };
  const ctx = { get: key => key === 'lsp' ? lsp : undefined };
  for (const [direction, line] of [['drivers', 3], ['loads', 2]]) {
    const { label, results } = await traceSignal(ctx, doc, pos, direction);
    assert.match(label, /LSP only/);
    assert.equal(results.length, 1);
    assert.equal(results[0].span.start.line, line);
    assert.equal(results[0].span.uri, doc.uri);
  }
  assert.equal((await traceSignal({ get: () => undefined }, doc, pos, 'drivers')).results.length, 0);
});

test('quick trace jumps only to a unique, complete source site and leaves trees intact', async () => {
  const span = { file: '/logic.sv', start_line: 9, start_col: 10, end_line: 9, end_col: 21 };
  const edge = { from: 'top.a', to: 'top.y', kind: 'CombAssign', span };
  const response = { instancePaths: ['top'], edges: [edge, { ...edge, from: 'top.b' }], truncated: false };
  const hierarchy = { getActiveInstance: () => undefined, traceSignal: () => response };
  const ctx = { get: key => key === 'hierarchy' ? hierarchy : undefined };
  const trace = mode => traceSignal(ctx, doc, { line: 0, character: 17 }, 'drivers', 'top', mode);
  assert.equal((await trace('navigate')).jump, span, 'two operands of one expression');
  assert.equal((await trace('tree')).jump, undefined);
  assert.equal((await trace('tree')).results.length, 2);
  response.truncated = true;
  assert.equal((await trace('navigate')).jump, undefined);
  response.truncated = false;
  response.instancePaths.push('other');
  assert.equal((await trace('navigate')).jump, undefined);
  response.instancePaths.pop();
  response.edges.push({ ...edge, span: { ...span, start_line: 12 } });
  assert.equal((await trace('navigate')).jump, undefined);
  response.edges = [edge, { ...edge, span: undefined }];
  assert.equal((await trace('navigate')).jump, undefined);
});
