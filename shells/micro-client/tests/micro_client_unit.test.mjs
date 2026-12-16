import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveAppProtocolPath } from '../src/protocol_security.mjs';
import { watchRenderer } from '../src/renderer_health.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

test('a stalled workbench keeps its session and a crashed renderer offers native recovery', async () => {
  let title = 'VPlatform';
  const urls = [];
  const logs = [];
  const prompts = [];
  const win = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(),
    getTitle: () => title,
    setTitle: value => { title = value; },
    isDestroyed: () => false,
    loadURL: url => urls.push(url),
  });
  watchRenderer(win, {
    async showMessageBox(_win, options) {
      prompts.push(options);
      return { response: 0 };
    },
  }, line => logs.push(line));
  win.emit('unresponsive');
  win.emit('unresponsive');
  assert.match(title, /not responding/);
  win.emit('responsive');
  assert.equal(title, 'VPlatform');
  win.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
  assert.deepEqual(prompts, []);
  assert.deepEqual(urls, []);
  win.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 9 });
  await Promise.resolve();
  assert.match(logs.at(-1), /reason=oom, exitCode=9/);
  assert.match(prompts[0].message, /memory/);
  assert.match(prompts[0].detail, /reason=oom, exitCode=9/);
  assert.deepEqual(urls, ['app://workbench/index.html?editor=basic']);
});

test('a silent renderer gets one bounded probe and one warning without discarding edits', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let probes = 0;
  let answer;
  const warnings = [];
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), {
      getOSProcessId: () => 42,
      executeJavaScript: () => new Promise(resolve => { probes++; answer = resolve; }),
    }),
  });
  watchRenderer(win, { async showMessageBox(_win, options) { warnings.push(options); } }, () => {});
  win.webContents.emit('did-finish-load');
  t.mock.timers.tick(14999);
  assert.equal(warnings.length, 0);
  t.mock.timers.tick(30000);
  assert.equal(probes, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].detail, /PID 42.*10 seconds/);
  answer(true);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  assert.equal(probes, 2);
  win.emit('closed');
  t.mock.timers.tick(30000);
  assert.equal(warnings.length, 1);
});

test('app:// protocol resolver blocks traversal, symlink escape, and unknown plugins', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-proto-sec-'));
  try {
    const wbRoot = path.join(tmp, 'web');
    const pluginDir = path.join(tmp, 'plugins', 'vp-ext-demo');
    const secretFile = path.join(tmp, 'secret.txt');
    fs.mkdirSync(path.join(pluginDir, 'web'), { recursive: true });
    fs.mkdirSync(wbRoot, { recursive: true });
    fs.writeFileSync(path.join(wbRoot, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(pluginDir, 'web', 'index.mjs'), 'export default () => {};');
    fs.writeFileSync(secretFile, 'TOP_SECRET');
    fs.symlinkSync(secretFile, path.join(pluginDir, 'web', 'escape.mjs'));

    const pluginRoots = new Map([['vp-ext-demo', pluginDir]]);

    // Positive controls
    const idx = resolveAppProtocolPath('app://workbench/index.html', {
      workbenchRoot: wbRoot,
      pluginRoots,
    });
    assert.equal(idx.mimeType, 'text/html; charset=utf-8');

    const plug = resolveAppProtocolPath('app://plugins/vp-ext-demo/web/index.mjs', {
      workbenchRoot: wbRoot,
      pluginRoots,
    });
    assert.equal(plug.mimeType, 'text/javascript; charset=utf-8');

    // Negative controls: ../ traversal, encoded traversal, symlink escape, unknown plugin
    assert.throws(
      () =>
        resolveAppProtocolPath('app://plugins/vp-ext-demo/../../secret.txt', {
          workbenchRoot: wbRoot,
          pluginRoots,
        }),
      (err) => err.statusCode === 403 || err.statusCode === 404,
    );
    assert.throws(
      () =>
        resolveAppProtocolPath('app://plugins/vp-ext-demo/%2e%2e/%2e%2e/secret.txt', {
          workbenchRoot: wbRoot,
          pluginRoots,
        }),
      (err) => err.statusCode === 403,
    );
    assert.throws(
      () =>
        resolveAppProtocolPath('app://plugins/vp-ext-demo/web/escape.mjs', {
          workbenchRoot: wbRoot,
          pluginRoots,
        }),
      (err) => err.statusCode === 403,
    );
    assert.throws(
      () =>
        resolveAppProtocolPath('app://plugins/vp-unknown/web/index.mjs', {
          workbenchRoot: wbRoot,
          pluginRoots,
        }),
      (err) => err.statusCode === 404,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('micro-client web build emits singleton importmap vendor bundles and dockview CSS', () => {
  const webDir = path.join(REPO_ROOT, 'shells/micro-client/dist/web');
  const expectedFiles = [
    'index.html',
    'styles.css',
    'dockview.css',
    'bootstrap.mjs',
    'vendor/cordis.mjs',
    'vendor/contracts.mjs',
  ];
  for (const rel of expectedFiles) {
    const full = path.join(webDir, rel);
    assert.ok(fs.existsSync(full), `Expected built web asset: ${full}`);
    assert.ok(fs.statSync(full).size > 0, `Built web asset must be non-empty: ${full}`);
  }
  const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  assert.match(indexHtml, /<script type="importmap">/);
  assert.match(indexHtml, /"cordis": "\.\/vendor\/cordis\.mjs"/);
  assert.match(indexHtml, /"@vplatform\/contracts": "\.\/vendor\/contracts\.mjs"/);
  assert.match(indexHtml, /script-src 'self' app: 'sha256-[A-Za-z0-9+/=]+'/);
  assert.equal(indexHtml.includes('__IMPORTMAP_SHA256__'), false);
  for (const requiredId of [
    'id="vp-menubar"',
    'id="vp-toolbar"',
    'id="vp-workbench-root"',
    'id="vp-statusbar"',
    'id="vp-status-ipc"',
    'id="vp-status-plugins"',
    'id="vp-vnc-toggle"',
    'id="vp-overlay-backdrop"',
  ]) {
    assert.ok(indexHtml.includes(requiredId), `index.html must include ${requiredId}`);
  }
  const stylesCss = fs.readFileSync(path.join(webDir, 'styles.css'), 'utf8');
  for (const requiredSelector of [
    '.vp-dockview-theme',
    '#vp-menubar',
    '#vp-toolbar',
    '.vp-vedit-gutter',
    '.vp-syn-keyword',
    '.vp-workspace-files',
    '.vp-overlay-dialog',
  ]) {
    assert.ok(stylesCss.includes(requiredSelector), `styles.css must define ${requiredSelector}`);
  }
});

test('micro-client shell build emits self-contained main.mjs and CJS preload.cjs with zero relative workspace imports', () => {
  const shellDir = path.join(REPO_ROOT, 'shells/micro-client/dist/shell');
  for (const rel of ['main.mjs', 'preload.cjs', 'package.json']) {
    const full = path.join(shellDir, rel);
    assert.ok(fs.existsSync(full), `Expected built shell asset: ${full}`);
    assert.ok(fs.statSync(full).size > 0, `Built shell asset must be non-empty: ${full}`);
  }
  const mainJs = fs.readFileSync(path.join(shellDir, 'main.mjs'), 'utf8');
  const importSpecifiers = Array.from(
    mainJs.matchAll(/^\s*import\s+[^;]*?\s+from\s+["']([^"']+)["']/gm),
    (m) => m[1],
  );
  assert.ok(importSpecifiers.length > 0);
  for (const spec of importSpecifiers) {
    assert.ok(
      spec === 'electron' || spec.startsWith('node:'),
      `Bundled standalone shell/main.mjs must only import 'electron' or 'node:*', found '${spec}'`,
    );
  }
  const pkgJson = JSON.parse(fs.readFileSync(path.join(shellDir, 'package.json'), 'utf8'));
  assert.equal(pkgJson.type, 'module');
  assert.equal(pkgJson.main, './main.mjs');
});
