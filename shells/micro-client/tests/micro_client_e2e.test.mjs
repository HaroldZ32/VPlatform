import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ZeroPortHostBridge } from '../src/host_bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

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
