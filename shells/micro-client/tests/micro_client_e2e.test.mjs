import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWorkbenchKernel } from '@vplatform/kernel';
import WorkspacePlugin from '@vplatform/plugin-workspace';
import { ZeroPortHostBridge } from '../src/host_bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

function wrapBridgeAsHostTransport(bridge) {
  return {
    mode: 'micro-client-stdio',
    request: (method, params) => bridge.request(method, params),
    notify: (method, params) => bridge.notify(method, params),
    onNotification: (method, handler) =>
      bridge.onNotification((msg) => {
        if (msg.method === method) handler(msg.params);
      }),
    openBinaryStream: (streamId, onChunk) => {
      const off = bridge.onBinaryFrame((frame) => {
        if (frame.streamId === streamId) onChunk(frame.payload, frame.flags);
      });
      return {
        write: (data, flags = 0) => bridge.sendBinaryFrame(streamId, flags, data),
        close: () => off(),
      };
    },
  };
}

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

test('Full-stack M1-T1 E2E: vplatform-host (vp-workspace) <-> Cordis kernel <-> plugin-workspace (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-ws-fullstack-'));
  try {
    const projDir = path.join(tmp, 'soc_top');
    const ipDir = path.join(tmp, 'vendor_ip');
    fs.mkdirSync(path.join(projDir, 'rtl'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'sub/fifo'), { recursive: true });
    fs.mkdirSync(path.join(projDir, 'tb'), { recursive: true });
    fs.mkdirSync(ipDir, { recursive: true });

    fs.writeFileSync(path.join(projDir, 'rtl/alu.sv'), 'module alu; endmodule\n');
    fs.writeFileSync(path.join(projDir, 'sub/fifo/fifo.sv'), 'module fifo; endmodule\n');
    fs.writeFileSync(path.join(projDir, 'tb/tb_alu.sv'), 'module tb_alu; endmodule\n');
    fs.writeFileSync(path.join(ipDir, 'ext_pll.sv'), 'module ext_pll; endmodule\n');

    // -F resolves relative to sub/fifo/
    fs.writeFileSync(path.join(projDir, 'sub/fifo/fifo.f'), 'fifo.sv\n');
    fs.writeFileSync(
      path.join(projDir, 'rtl/lint.f'),
      'rtl/alu.sv\n-F ../sub/fifo/fifo.f\n${IP_HOME}/ext_pll.sv\n',
    );
    fs.writeFileSync(path.join(projDir, 'tb/sim.f'), '-f rtl/lint.f\ntb/tb_alu.sv\n');
    fs.writeFileSync(
      path.join(projDir, 'vplatform.toml'),
      `[project]
name = "soc_top"
default_target = "lint"
top_module = "alu"

[targets.lint]
kind = "lint"
filelists = ["rtl/lint.f"]
defines = ["LINT_PASS=1"]

[targets.sim]
kind = "sim"
top_module = "tb_alu"
filelists = ["tb/sim.f"]
defines = ["SIM_PASS=1"]
`,
    );

    const bridge = new ZeroPortHostBridge({ hostBinary: hostBin });
    bridge.start();
    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
      });
      const wsFiber = ctx.use(WorkspacePlugin);
      await wsFiber;

      const observedSnapshots = [];
      ctx.on('workspace/snapshotChanged', (snap) => {
        observedSnapshots.push(snap);
      });

      // 1. Open workspace via plugin command -> missing IP_HOME collected cleanly, 0 crash.
      await ctx.command.executeCommand('workspace.open', projDir);
      let projVm = await ctx.command.executeCommand('workspace.getProjectViewModel');
      assert.equal(projVm.targetName, 'lint');
      assert.deepEqual(projVm.missingVariables, ['IP_HOME']);
      assert.equal(projVm.sourceCount, 2);

      // 2. Resolve missing variable -> broadcasts workspace/snapshotChanged + populates From filelist (1).
      await ctx.command.executeCommand('workspace.resolveMissingVariables', { IP_HOME: ipDir });
      projVm = await ctx.command.executeCommand('workspace.getProjectViewModel');
      assert.deepEqual(projVm.missingVariables, []);
      assert.equal(projVm.sourceCount, 3);
      assert.equal(projVm.externalCount, 1);

      const filesVm = await ctx.command.executeCommand('workspace.getFilesViewModel');
      assert.equal(filesVm.fromFilelistLabel, 'From filelist (1)');
      assert.equal(filesVm.externalFiles[0].displayName, 'ext_pll.sv');

      // 3. Switch target lint -> sim.
      await ctx.command.executeCommand('workspace.switchTarget', 'sim');
      projVm = await ctx.command.executeCommand('workspace.getProjectViewModel');
      assert.equal(projVm.targetName, 'sim');
      assert.equal(projVm.topModule, 'tb_alu');
      assert.equal(projVm.sourceCount, 4);
      assert.ok(observedSnapshots.length >= 3, 'workspace/snapshotChanged must broadcast on every update');

      // 4. Verify 0 TCP listening ports on host.
      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      // 5. Unmount plugin-workspace -> 0 panels & 0 workspace commands left.
      await wsFiber.dispose();
      assert.equal(ctx.layout.listPanels().length, 0);
      assert.equal(ctx.command.listCommands().length, 0);

      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
