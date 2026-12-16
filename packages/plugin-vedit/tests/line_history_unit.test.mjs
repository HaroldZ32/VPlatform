import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from 'cordis';
import { registerLineHistory } from '../dist/lineHistory.js';

const entry = (line, extra) => ({
  line, author: '林 *A*', time: 1720000000, subject: '修复 [link](command:x) ![image](https://example.org)',
  short_hash: 'abcd1234', ...extra,
});

function setup(t, answer) {
  const ctx = new Context();
  const model = {};
  const panel = { focused: true, activeDoc: { uri: 'file:///a.sv', path: '/a.sv', version: 1 } };
  const calls = [], actions = [];
  let selection = { startLineNumber: 1, endLineNumber: 1 };
  let provider, select, edit, switchModel;
  ctx.provide('transport', { async request(method, params) {
    calls.push([method, params]);
    return answer(params);
  } });
  const disposable = { dispose() {} };
  const registration = registerLineHistory({
    registerHoverProvider(_, value) { provider = value; return disposable; },
  }, ctx, {
    getModel: () => model, getSelection: () => selection, hasTextFocus: () => true,
    onDidChangeCursorSelection(fn) { select = fn; return disposable; },
    onDidChangeModelContent(fn) { edit = fn; return disposable; },
    onDidChangeModel(fn) { switchModel = fn; return disposable; },
    trigger(...args) { actions.push(args); },
  }, () => panel);
  t.after(() => { registration.dispose(); return ctx.fiber.dispose(); });
  return {
    ctx, calls, panel, actions, edit, switchModel,
    select(line, empty = false) {
      selection = { startLineNumber: line, endLineNumber: line, isEmpty: () => empty };
      select({ selection, secondarySelections: [], source: 'mouse' });
    },
    hover: async (line, token = {}, target = model) =>
      (await provider.provideHover(target, { lineNumber: line, column: 1 }, token))?.contents[0].value,
  };
}

test('line history is lazy, focused, cached, and treats metadata as plain text', async t => {
  const env = setup(t, () => [entry(1), entry(2, { short_hash: '00000000' })]);
  assert.equal(await env.hover(2), undefined);
  assert.equal(await env.hover(1, {}, {}), undefined);
  assert.equal(await env.hover(1, { isCancellationRequested: true }), undefined);
  env.panel.focused = false;
  assert.equal(await env.hover(1), undefined);
  env.panel.focused = true;
  assert.equal(env.calls.length, 0);
  const [first, second] = await Promise.all([env.hover(1), env.hover(1)]);
  assert.equal(first, second);
  assert.match(first, /林 .*abcd1234.*L1/);
  assert.ok(first.includes(new Date(1720000000000).toLocaleString()));
  assert.match(first, /修复/);
  assert.doesNotMatch(first, /\*A\*|\]\(|command:|https:/);
  env.select(2);
  assert.match(await env.hover(2), /Uncommitted changes.*L2/);
  assert.deepEqual(env.calls, [['host/vcs.blame', { active_file: '/a.sv', line: 1 }]]);
  env.ctx.emit('vcs/statusChanged', {});
  await env.hover(2);
  env.ctx.emit('editor/bufferDirty', { uri: 'file:///a.sv', isDirty: false });
  await env.hover(2);
  assert.equal(env.calls.length, 3);
});

test('only the last stable selection opens a hover without taking focus', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup(t, () => null);
  for (let i = 1; i < 100; i++) {
    env.select(i);
    t.mock.timers.tick(10);
  }
  assert.equal(env.calls.length, 0);
  assert.equal(env.actions.length, 0);
  t.mock.timers.tick(350);
  assert.deepEqual(env.actions, [['vedit', 'editor.action.showHover', { focus: 'noAutoFocus' }]]);
  env.select(2);
  env.select(3, true);
  t.mock.timers.tick(400);
  env.select(4);
  env.switchModel();
  t.mock.timers.tick(400);
  assert.equal(env.actions.length, 1);
});

test('an in-flight request cannot annotate a new model or enqueue cancelled selections', async t => {
  const slow = Promise.withResolvers();
  const env = setup(t, ({ active_file }) => active_file === '/a.sv' ? slow.promise : [entry(1, {author:'new'})]);
  const previous = env.hover(1);
  env.select(40);
  const skipped = env.hover(40);
  env.switchModel();
  env.panel.activeDoc.path = '/b.sv';
  env.select(1);
  const next = env.hover(1);
  assert.equal(env.calls.length, 1);
  slow.resolve([entry(1)]);
  assert.equal(await previous, undefined);
  assert.equal(await skipped, undefined);
  assert.match(await next, /new/);
  assert.equal(env.calls.length, 2);
});

test('dirty buffers map shifted lines to disk and never blame inserted or expensive edits', async t => {
  const env = setup(t, ({ line }) => [entry(line)]);
  Object.assign(env.panel.activeDoc, { isDirty: true, lineCount: 4 });
  env.panel.savedText = 'first\r\nsecond\r\n';
  env.panel.activeText = 'new\nfirst\nsecond\n';
  assert.match(await env.hover(1), /Unsaved/);
  assert.equal(env.calls.length, 0);
  env.select(3);
  assert.match(await env.hover(3), /L3/);
  assert.equal(env.calls[0][1].line, 2);
  env.edit();
  env.panel.activeDoc.lineCount = 100_000;
  assert.match(await env.hover(3), /Save to see/);
  assert.equal(env.calls.length, 1);
});

test('unsupported repositories are quiet and cached, failed requests recover', async t => {
  let fail = true;
  const env = setup(t, () => {
    if (fail) throw new Error('unavailable');
    return null;
  });
  assert.equal(await env.hover(1), undefined);
  fail = false;
  assert.equal(await env.hover(1), undefined);
  env.select(80);
  assert.equal(await env.hover(80), undefined);
  assert.equal(env.calls.length, 2);
});
