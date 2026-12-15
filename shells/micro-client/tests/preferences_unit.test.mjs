import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { transformSync } from 'esbuild';

const source = readFileSync(new URL('../web/themes.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
const prefs = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

test('legacy UI seeds missing profile preferences once and never overwrites user choices', () => {
  const store = new Map();
  globalThis.window = { localStorage: {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  } };
  globalThis.document = { documentElement: { dataset: {}, style: { setProperty() {} } } };
  try {
    prefs.applyProductTheme(prefs.loadSavedThemeId(), false);
    prefs.applyUiFontSize(prefs.loadSavedFontSize(), false);
    assert.equal(prefs.loadSavedVncCrisp(true), true);
    assert.equal(store.size, 0);
    assert.equal(prefs.migrateUiPreferences({ theme: 'bohe', fontSize: 14, vncCrisp: false }), true);
    assert.equal(prefs.loadSavedThemeId(), 'bohe');
    assert.equal(prefs.loadSavedFontSize(), 14);
    assert.equal(prefs.loadSavedVncCrisp(true), false);
    prefs.applyProductTheme('qingkong');
    prefs.applyUiFontSize(15);
    prefs.saveVncCrisp(true);
    assert.equal(prefs.migrateUiPreferences({ theme: 'yaoshi', fontSize: 16, vncCrisp: false }), false);
    assert.equal(prefs.loadSavedThemeId(), 'qingkong');
    assert.equal(prefs.loadSavedFontSize(), 15);
    assert.equal(prefs.loadSavedVncCrisp(false), true);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('missing storage leaves personal preferences usable for the current session', () => {
  assert.equal(prefs.migrateUiPreferences({ theme: 'bohe', fontSize: 14, vncCrisp: false }), false);
  assert.equal(prefs.loadSavedThemeId(), 'shenye');
  assert.equal(prefs.loadSavedFontSize(), 13);
  assert.equal(prefs.loadSavedVncCrisp(true), true);
  assert.doesNotThrow(() => prefs.saveVncCrisp(false));
});
