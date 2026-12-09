import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ZeroPortHostBridge } from '../src/host_bridge.mjs';
import { resolveAppProtocolPath } from '../src/protocol_security.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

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

test('ZeroPortHostBridge communicates with real vplatform-host over 5-FD pipes (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-bridge-e2e-'));
  try {
    const extDir = path.join(tmp, 'vp-ext-hello');
    fs.mkdirSync(path.join(extDir, 'web'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'web', 'index.mjs'), 'export default () => {};');
    fs.writeFileSync(
      path.join(extDir, 'plugin.toml'),
      `schema_version = 1
[plugin]
id = "vp-ext-hello"
name = "Hello Out-Of-Tree"
version = "0.1.0"
license = "MIT"
[engines]
vplatform = ">=0.1.0, <1.0.0"
[web]
entry = "web/index.mjs"
`,
    );

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      extraEnv: { VPLATFORM_PLUGIN_PATH: tmp },
    });
    bridge.start();

    try {
      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.ok, true);
      assert.equal(ping.tcp_listeners, 0);

      const list = await bridge.request('host/plugins.list', {});
      assert.ok(list.active.some((p) => p.id === 'vp-ext-hello'));

      // Verify zero-copy binary loopback on dedicated fd 3 -> fd 4 (streamId 0).
      const echoed = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('binary echo timeout')), 3000);
        const off = bridge.onBinaryFrame((frame) => {
          if (frame.streamId === 0) {
            clearTimeout(timer);
            off();
            resolve(frame);
          }
        });
        bridge.sendBinaryFrame(0, 0, new Uint8Array([0x10, 0x20, 0x30, 0x40]));
      });
      assert.deepEqual(Array.from(echoed.payload), [0x10, 0x20, 0x30, 0x40]);
    } finally {
      await bridge.shutdown();
    }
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
});
