import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePreferences, savePreferences, editorOptions } from '../dist/preferences.js';

test('VEdit validates stored values and only forwards editor options', () => {
  const defaults = parsePreferences(null);
  assert.equal(defaults.wordWrap, 'off');
  assert.deepEqual(parsePreferences({ tabSize: 0, insertSpaces: 'no', cursorStyle: 'unknown',
    wordWrapColumn: 1.5, fontSize: 99, readOnly: true }), defaults);
  assert.equal(editorOptions(14).fontSize, 14);
  assert.deepEqual(editorOptions(14).quickSuggestions, { other: true, comments: false, strings: false });
  assert.equal(editorOptions(14).suggestOnTriggerCharacters, true);
  savePreferences({ minimap: true, wordWrap: 'bounded', ruler: 120, fontSize: 16, quickSuggestions: false });
  const options = editorOptions(14);
  assert.equal(options.minimap.enabled, true);
  assert.equal(options.wordWrap, 'bounded');
  assert.equal(options.fontSize, 16);
  assert.equal(options.quickSuggestions.other, false);
  assert.deepEqual(options.rulers, [120]);
  assert.equal('detectIndentation' in options, false);
  savePreferences(defaults);
  assert.deepEqual(editorOptions(14).rulers, []);
});

test('legacy indentation survives migration, manual settings and detection use the same defaults', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const data = new Map([['vplatform.editor.indent', '{"tabSize":8,"insertSpaces":false}']]);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => data.get(k), setItem: (k, v) => data.set(k, v),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const prefs = await import('../dist/preferences.js?legacy');
  const changes = [];
  const model = {
    detectIndentation: (...args) => changes.push(args),
    updateOptions: opts => changes.push(opts),
  };
  prefs.applyIndentation(model);
  assert.equal(prefs.savePreferences({ detectIndentation: true, tabSize: 2 }), true);
  const restored = await import('../dist/preferences.js?restored');
  restored.applyIndentation(model);
  assert.deepEqual(changes, [{ tabSize: 8, indentSize: 8, insertSpaces: false }, [false, 2]]);
  globalThis.localStorage.setItem = () => { throw new Error('unavailable'); };
  assert.equal(restored.savePreferences({ wordWrap: 'on' }), false);
  assert.equal(restored.editorOptions(12).wordWrap, 'on');
});
