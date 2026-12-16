import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from 'cordis';
import { Range } from 'monaco-editor/esm/vs/editor/common/core/range.js';
import { CompletionItemKind, CompletionItemInsertTextRule } from 'monaco-editor/esm/vs/editor/common/standalone/standaloneEnums.js';
import { registerCompletions } from '../dist/completion.js';

function setup(t, request) {
  const ctx = new Context();
  let server, provider, modelChanged;
  ctx.provide('lsp', { getActiveServer: () => server });
  const api = {
    CompletionItemKind, CompletionItemInsertTextRule,
    registerCompletionItemProvider(language, value) {
      assert.equal(language, 'test');
      assert.equal(provider, undefined);
      provider = value;
      return { dispose() { provider = undefined; } };
    },
  };
  const model = {
    getLanguageId: () => 'test', getVersionId: () => 1,
    getWordUntilPosition: () => ({ startColumn: 7 }),
    validateRange: r => Range.lift(r),
  };
  const pane = {
    getModel: () => model,
    onDidChangeModel(fn) { modelChanged = fn; return { dispose() {} }; },
    onDidChangeModelLanguage() { return { dispose() {} }; },
  };
  const registration = registerCompletions(api, ctx, pane, () => true, request);
  t.after(() => { registration.dispose(); return ctx.fiber.dispose(); });
  assert.equal(provider, undefined);
  const change = next => {
    server = next;
    ctx.emit(next ? 'lsp/serverRegistered' : 'lsp/serverUnregistered', { id: 'provider', languageIds: ['test'] });
  };
  change({ triggerCharacters: ['@'] });
  modelChanged();
  return {
    change, pane, model, get provider() { return provider; },
    complete: (context = { triggerKind: 0 }, token = {}) =>
      provider.provideCompletionItems(model, { lineNumber: 2, column: 9 }, context, token),
  };
}

const range = (start, end, line = 1) => ({ start: { line, character: start }, end: { line, character: end } });

test('completion maps UTF-16 positions, triggers, lists, snippets, metadata and additional edits', async t => {
  const calls = [];
  const env = setup(t, async (pos, context) => {
    calls.push({ pos, context });
    return {
      isIncomplete: true,
      itemDefaults: { insertTextFormat: 2, editRange: { insert: range(5, 8), replace: range(5, 10) } },
      items: [{
        label: 'call', kind: 3, textEditText: 'call($1)', detail: 'signature', sortText: '001',
        documentation: { kind: 'markdown', value: '**doc**', isTrusted: true }, filterText: 'cal', preselect: true,
        additionalTextEdits: [{ range: range(0, 0, 0), newText: 'import lib\n' }],
      }, {
        label: 'other', insertText: 'ignored', textEdit: { range: range(4, 9), newText: 'override' }, insertTextFormat: 1,
      }],
    };
  });
  assert.deepEqual(env.provider.triggerCharacters, ['@']);
  const result = await env.complete({ triggerKind: 1, triggerCharacter: '@' });
  assert.equal(result.incomplete, true);
  const [first, second] = result.suggestions;
  assert.equal(first.kind, CompletionItemKind.Function);
  assert.equal(first.insertTextRules, CompletionItemInsertTextRule.InsertAsSnippet);
  assert.equal(first.insertText, 'call($1)');
  assert.deepEqual(first.documentation, { value: '**doc**' });
  assert.deepEqual([first.sortText, first.filterText, first.detail, first.preselect], ['001', 'cal', 'signature', true]);
  assert.deepEqual(first.range.insert, { startLineNumber: 2, startColumn: 6, endLineNumber: 2, endColumn: 9 });
  assert.equal(first.range.replace.endColumn, 11);
  assert.deepEqual(first.additionalTextEdits, [{
    range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: 'import lib\n',
  }]);
  assert.equal(second.insertTextRules, undefined);
  assert.equal(second.insertText, 'override');
  assert.deepEqual(second.range, { startLineNumber: 2, startColumn: 5, endLineNumber: 2, endColumn: 10 });
  assert.deepEqual(calls[0], { pos: { line: 1, character: 8 }, context: { triggerKind: 2, triggerCharacter: '@' } });
  await env.complete({ triggerKind: 2 });
  assert.equal(calls[1].context.triggerKind, 3);
});

test('array results fall back to word range and skip invalid or overlapping edits', async t => {
  const env = setup(t, async () => [
    null, { label: '' }, { label: 'bad', textEdit: { newText: 'x', range: range(2, 3) } },
    { label: 'bad edit', textEdit: 'malformed' }, { label: 'no range', textEdit: { range: null, newText: 'x' } },
    { label: 'overlap', additionalTextEdits: [{ range: range(5, 7), newText: '' }] },
    { label: 'port', insertText: 'port(port)', kind: 5 }, { label: 'name' },
  ]);
  const { suggestions } = await env.complete();
  assert.deepEqual(suggestions.map(s => s.insertText), ['port(port)', 'name']);
  assert.equal(suggestions[0].kind, CompletionItemKind.Field);
  assert.deepEqual(suggestions[0].range, { startLineNumber: 2, startColumn: 7, endLineNumber: 2, endColumn: 9 });
});

test('typing ahead of the server automatically retriggers for the latest prefix only while focused', async t => {
  const env = setup(t, async () => [{ label: 'stale' }]);
  const triggers = [];
  let version = 1;
  env.model.getVersionId = () => version;
  env.pane.getPosition = () => ({ lineNumber: 2, column: 11 });
  env.pane.hasTextFocus = () => true;
  env.pane.getSelection = () => ({ isEmpty: () => true });
  env.pane.trigger = (...args) => triggers.push(args);
  const first = env.complete();
  version++;
  assert.equal(await first, undefined);
  assert.deepEqual(triggers, [['vedit', 'editor.action.triggerSuggest', { auto: true }]]);
  const second = env.complete();
  version++;
  env.pane.hasTextFocus = () => false;
  assert.equal(await second, undefined);
  assert.equal(triggers.length, 1);
});

test('cancelled requests, provider replacement, missing results and failures leave no stale suggestions', async t => {
  let reply = null;
  const env = setup(t, async () => reply);
  assert.equal(await env.complete(), undefined);
  reply = Promise.reject(new Error('offline'));
  assert.equal(await env.complete(), undefined);
  reply = [{ label: 'old' }];
  const token = {};
  const cancelled = env.complete(undefined, token);
  token.isCancellationRequested = true;
  assert.equal(await cancelled, undefined);
  const old = env.complete();
  env.change({ triggerCharacters: ['#'] });
  assert.equal(await old, undefined);
  assert.deepEqual(env.provider.triggerCharacters, ['#']);
  env.change(undefined);
  assert.equal(env.provider, undefined);
});
