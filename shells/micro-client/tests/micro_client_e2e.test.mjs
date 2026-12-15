import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSourceSpan1Based } from '@vplatform/contracts';
import { createWorkbenchKernel } from '@vplatform/kernel';
import AiFixerPlugin from '@vplatform/plugin-ai-fixer';
import ChipInsightPlugin from '@vplatform/plugin-chipinsight';
import FimPlugin from '@vplatform/plugin-fim';
import SchematicPlugin from '@vplatform/plugin-schematic';
import SearchPlugin from '@vplatform/plugin-search';
import TerminalPlugin from '@vplatform/plugin-terminal';
import VcsPlugin from '@vplatform/plugin-vcs';
import VEditEditorService from '@vplatform/plugin-vedit';
import WaveformPlugin from '@vplatform/plugin-waveform';
import WorkspacePlugin from '@vplatform/plugin-workspace';
import { ZeroPortHostBridge } from '../src/host_bridge.mjs';
import { buildSshCommandArgs, RemoteSshTunnelTransport } from '../src/ssh_transport.mjs';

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

test('Fast kernel tasks deliver both pipes before completion over 5-FD IPC', { timeout: 8000 }, async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  const bridge = new ZeroPortHostBridge({ hostBinary: hostBin });
  bridge.start();
  const ctx = await createWorkbenchKernel({ transport: wrapBridgeAsHostTransport(bridge) });
  try {
    const runs = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
      const output = [];
      const run = await ctx.task.spawnTask({
        label: `fast task ${index}`, ownerPluginId: 'test', command: '/bin/sh',
        args: ['-c', 'printf "%s\\n" "stdout-$1"; printf "%s\\n" "stderr-$1" >&2', 'task', String(index)],
      }, (bytes) => output.push(Buffer.from(bytes)));
      const done = await run.done;
      assert.equal(done.taskId, run.taskId);
      assert.equal(done.state, 'exited');
      assert.equal(done.exitCode, 0);
      assert.deepEqual(Buffer.concat(output).toString('utf8').trim().split('\n').sort(), [
        `stderr-${index}`, `stdout-${index}`,
      ]);
      return run.streamId;
    }));
    assert.equal(new Set(runs).size, runs.length);
  } finally {
    await ctx.fiber.dispose();
    await bridge.shutdown();
  }
});

test('Plugin disposal cancels its real task and suppresses subsequent output', { timeout: 8000 }, async () => {
  const hostBinary = path.join(REPO_ROOT, 'target/release/vplatform-host');
  const bridge = new ZeroPortHostBridge({ hostBinary });
  bridge.start();
  const ctx = await createWorkbenchKernel({ transport: wrapBridgeAsHostTransport(bridge) });
  try {
    const output = [];
    let pending;
    const plugin = ctx.use({
      inject: ['task'],
      apply(pluginCtx) {
        pending = pluginCtx.task.spawnTask({
          label: 'owned task', ownerPluginId: 'test', command: '/bin/sh',
          args: ['-c', 'sleep 4; printf "late output\\n"'],
        }, (bytes) => output.push(Buffer.from(bytes)));
      },
    });
    await plugin;
    const run = await pending;
    const staleCancellation = await bridge.request('host/task.cancel', {
      task_id: run.taskId, stream_id: run.streamId + 1,
    });
    assert.equal(staleCancellation.cancelled, false);
    assert.ok((await ctx.task.listActiveTasks()).some(({ taskId }) => taskId === run.taskId));
    const completion = assert.rejects(run.done, /task owner was disposed/i);
    await plugin.dispose();
    await completion;
    const until = performance.now() + 1000;
    while ((await ctx.task.listActiveTasks()).some(({ taskId }) => taskId === run.taskId)) {
      assert.ok(performance.now() < until, 'disposed task stayed active');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(output, []);
  } finally {
    await ctx.fiber.dispose();
    await bridge.shutdown();
  }
});

test('Host shutdown and restart settle old tasks once and isolate the next session', { timeout: 8000 }, async () => {
  const hostBinary = path.join(REPO_ROOT, 'target/release/vplatform-host');
  const bridge = new ZeroPortHostBridge({ hostBinary });
  let closures = 0;
  bridge.onNotification(({ method }) => { if (method === 'host/transport.closed') closures += 1; });
  bridge.start();
  const ctx = await createWorkbenchKernel({ transport: wrapBridgeAsHostTransport(bridge) });
  try {
    for (let cycle = 1; cycle <= 12; cycle += 1) {
      const old = await ctx.task.spawnTask({
        taskId: 'reused', label: 'old session task', ownerPluginId: 'test',
        command: '/bin/sleep', args: ['5'],
      });
      const oldDone = assert.rejects(old.done, /host disconnected/i);
      await bridge.shutdown();
      assert.equal(closures, cycle, 'shutdown waits for one close notification per host');
      bridge.start();
      const ping = await bridge.request('host/ping');
      assert.equal(ping.tcp_listeners, 0);
      await oldDone;
      const output = [];
      const current = await ctx.task.spawnTask({
        taskId: 'reused', label: 'new session task', ownerPluginId: 'test',
        command: '/bin/sh', args: ['-c', 'printf current'],
      }, (bytes) => output.push(Buffer.from(bytes)));
      assert.notEqual(current.streamId, old.streamId);
      assert.equal((await current.done).exitCode, 0);
      assert.equal(Buffer.concat(output).toString(), 'current');
      assert.equal(closures, cycle);
    }
  } finally {
    await ctx.fiber.dispose();
    await bridge.shutdown();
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

test('M1-T2 E2E (no engine plugin): plugin-vedit starts cleanly, handles CJK 0-offset jump & atomic save', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m1-t2-no-engine-'));
  try {
    const emptyPluginsDir = path.join(tmp, 'empty_plugins');
    fs.mkdirSync(emptyPluginsDir, { recursive: true });
    const svPath = path.join(tmp, 'zh_alu.sv');
    // "// 中文注释 wire sig_a;" -> "// "(3) + "中文注释"(12) + " wire "(6) = 21 UTF-8 bytes -> 1-based byte col 22
    // UTF-16 code units before sig_a = 3 + 4 + 6 = 13 -> 0-based UTF-16 col 13
    fs.writeFileSync(
      svPath,
      '// 中文注释 wire sig_a;\nmodule zh_alu(input logic a, output logic y);\n  assign y = a;\nendmodule\n',
    );

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      extraEnv: { VPLATFORM_PLUGIN_PATH: emptyPluginsDir },
    });
    bridge.start();
    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
      });
      const wsFiber = ctx.use(WorkspacePlugin);
      const edFiber = ctx.use(VEditEditorService);
      await wsFiber;
      await edFiber;

      // No engine plugins discovered -> LSP server list is empty, zero errors!
      assert.equal(ctx.lsp.listServers().length, 0);

      await ctx.editor.openSpan(
        createSourceSpan1Based({
          file: svPath,
          start_line: 1,
          start_col: 22,
          end_line: 1,
          end_col: 26,
        }),
      );
      const doc = ctx.editor.getOpenDocuments()[0];
      assert.equal(doc.languageId, 'systemverilog');
      assert.equal(doc.activeRange?.start.line, 0);
      assert.equal(doc.activeRange?.start.character, 13);

      // Edit and atomically save through zero-port host/fs.writeText.
      const updatedText =
        '// 中文注释已更新 wire sig_a;\nmodule zh_alu(input logic a, output logic y);\n  assign y = ~a;\nendmodule\n';
      ctx.editor.updateBuffer(svPath, updatedText);
      await ctx.editor.saveDocument(svPath);
      assert.equal(fs.readFileSync(svPath, 'utf8'), updatedText);

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await edFiber.dispose();
      await wsFiber.dispose();
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1-T2 E2E (dynamic engine plugin via $VPLATFORM_PLUGIN_PATH): discovers, activates, and cleanly unmounts', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  const pluginsRoot = path.join(REPO_ROOT, 'plugins');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);
  assert.ok(fs.existsSync(pluginsRoot), `Expected plugins dir at ${pluginsRoot}`);

  // Optional live binary override via env (never hardcode workstation paths or commit LGPL binaries).
  const candidateBin = process.env.VPLATFORM_VERICORE_BIN;
  const liveBinary = candidateBin && fs.existsSync(candidateBin) ? candidateBin : undefined;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m1-t2-dyn-plugin-'));
  try {
    const rtlDir = path.join(tmp, 'rtl');
    fs.mkdirSync(rtlDir, { recursive: true });

    // Generate a 100-module synthetic RTL project + Chinese-comment leaf module.
    const flLines = [];
    for (let i = 0; i < 99; i += 1) {
      const f = path.join(rtlDir, `blk_${i}.sv`);
      fs.writeFileSync(
        f,
        `module blk_${i}(input logic a, output logic y);\n  assign y = a;\nendmodule\n`,
      );
      flLines.push(`rtl/blk_${i}.sv`);
    }
    const targetSv = path.join(rtlDir, 'leaf_zh.sv');
    fs.writeFileSync(
      targetSv,
      `// 中文注释测试行\nmodule leaf_zh(input logic clk, input logic d, output logic q);\n  always_comb begin\n    if (clk) q = d;\n  end\nendmodule\n`,
    );
    flLines.push('rtl/leaf_zh.sv');
    const loopSv = path.join(rtlDir, 'loop_blk.sv');
    fs.writeFileSync(
      loopSv,
      `module loop_blk(input logic a, output logic x, output logic y);\n  assign x = y & a;\n  assign y = ~x;\nendmodule\n`,
    );
    flLines.push('rtl/loop_blk.sv');
    const vhdlFile = path.join(rtlDir, 'vhdl_buf.vhd');
    fs.writeFileSync(
      vhdlFile,
      `library ieee;\nuse ieee.std_logic_1164.all;\nentity vhdl_buf is\n  port (\n    d : in  std_logic;\n    q : out std_logic\n  );\nend entity vhdl_buf;\narchitecture rtl of vhdl_buf is\nbegin\n  q <= d;\nend architecture rtl;\n`,
    );
    flLines.push('rtl/vhdl_buf.vhd');
    fs.writeFileSync(path.join(tmp, 'soc.f'), `${flLines.join('\n')}\n`);

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      extraEnv: {
        VPLATFORM_PLUGIN_PATH: pluginsRoot,
        ...(liveBinary ? { VPLATFORM_VERICORE_BIN: liveBinary } : {}),
      },
    });
    bridge.start();

    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
        pluginResolver: async (rec) => {
          const entryAbs = path.join(rec.root_dir, rec.manifest.web.entry);
          const mod = await import(pathToFileURL(entryAbs).href);
          return mod.default ?? mod;
        },
      });
      await ctx.use(WorkspacePlugin);
      await ctx.use(VEditEditorService);
      await ctx.use(ChipInsightPlugin);

      const list = await bridge.request('host/plugins.list', { refresh: true });
      ctx.pluginLoader.registerDiscovered(list.active);
      assert.ok(list.active.length >= 1, 'Expected at least 1 discovered engine plugin');

      // Lazy activate on SystemVerilog language event (must also register VHDL LSP).
      await ctx.pluginLoader.activateForEvent('onLanguage:systemverilog');
      assert.ok(ctx.lsp.getActiveServer('systemverilog'), 'Expected active SV LSP server');
      assert.ok(ctx.lsp.getActiveServer('vhdl'), 'Expected active VHDL LSP server');
      assert.ok(ctx.diagnostics.listProviders().length >= 1);
      assert.ok(ctx.waiver.listProviders().length >= 1);

      await ctx.command.executeCommand('workspace.open', tmp);

      if (liveBinary) {
        // Real 100+ module live daemon E2E over Unix Domain Socket (0 TCP ports!).
        let diags = { total: 0, items: [] };
        for (let attempt = 0; attempt < 25; attempt += 1) {
          diags = await ctx.diagnostics.queryDiagnostics({ offset: 0, limit: 200 });
          const tree = await ctx.hierarchy.getTree();
          if (tree.length >= 101) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        const tree = await ctx.hierarchy.getTree();
        assert.ok(tree.length >= 101, `Expected 101+ indexed RTL modules, got ${tree.length}`);

        // Verify live CI-VeriCore 0.1.0 Graph-RCA clusters & diagnostic-ID -> Cone-of-Influence resolution.
        const clusters = await ctx.diagnostics.getRootCauseClusters();
        assert.ok(clusters.length >= 1, 'Expected live CombLoop RootCauseCluster from CI-VeriCore 0.1.0');
        assert.ok(
          clusters.some((c) => c.summary.includes('VC-L3-COMB-LOOP')),
          `Expected mapped VC-L3-COMB-LOOP cluster summary, got ${JSON.stringify(clusters)}`,
        );

        const loopDiag = diags.items.find((d) => d.rule_id === 'VC-L3-COMB-LOOP');
        assert.ok(loopDiag, 'Expected live VC-L3-COMB-LOOP diagnostic from loop_blk.sv');
        assert.ok(loopDiag.cluster_id, 'Expected live diagnostic to carry correlated cluster_id');

        const liveCone = await ctx.schematic.openConeForDiagnostic('vp-plugin-vericore', loopDiag.id);
        assert.ok(liveCone && liveCone.nodes.length >= 2, 'Expected real multi-node logic cone from CI-VeriCore');
        assert.ok(
          liveCone.nodes.some((n) => n.highlight === 'root_cause' || n.highlight === 'loop_member'),
          `Expected root_cause/loop_member highlight in live cone, got ${JSON.stringify(liveCone.nodes)}`,
        );
        assert.ok(liveCone.edges.length >= 1, 'Expected real cone edges from CI-VeriCore');

        // Verify vericore.runFormal command works cleanly (degrades gracefully if yosys/solver absent).
        const formalRes = await ctx.command.executeCommand('vericore.runFormal', {
          module: 'leaf_zh',
          wait: true,
        });
        assert.ok(
          ['completed', 'degraded'].includes(formalRes.state),
          `Expected completed or degraded formal state, got ${JSON.stringify(formalRes)}`,
        );

        const ciState = await ctx.command.executeCommand('chipinsight.refresh');
        assert.ok(
          ciState.hierarchyTree.length >= 1,
          'ChipInsight hierarchy tree must populate from live engine plugin',
        );

        const rerun = await ctx.command.executeCommand('chipinsight.runAnalysis');
        assert.ok(rerun.findingsTotal > 0);
        const scoped = await ctx.command.executeCommand('chipinsight.showFile', loopSv);
        const loop = scoped.visibleRows.find(row => row.item?.rule_id === 'VC-L3-COMB-LOOP')?.item;
        assert.ok(loop, 'file scope must contain the real combinational loop');
        assert.ok(scoped.visibleRows.every(row => row.item.span.file === loopSv));
        await ctx.command.executeCommand('chipinsight.jumpToFinding', loop);
        const openedLoop = ctx.editor.getOpenDocuments().find(doc => doc.path === loopSv);
        assert.equal(openedLoop?.activeRange?.start.line, loop.span.start_line - 1);
        assert.equal(ctx.hierarchy.getActiveInstance()?.activeHierPath, 'loop_blk');
        assert.equal(ctx.hierarchy.getActiveInstance()?.moduleName, 'loop_blk');

        // Open Chinese-comment leaf module and measure single-module body edit + diagnostics refresh.
        await ctx.editor.openFile(targetSv);
        const t0 = performance.now();
        ctx.editor.updateBuffer(
          targetSv,
          `// 中文注释测试行\nmodule leaf_zh(input logic clk, input logic d, output logic q);\n  always_comb begin\n    q = 1'b0;\n    if (clk) q = d;\n  end\nendmodule\n`,
        );
        // Query diagnostics synchronously after edit to verify incremental responsiveness.
        await ctx.diagnostics.queryDiagnostics({ offset: 0, limit: 100 });
        const editMs = performance.now() - t0;
        assert.ok(editMs < 500, `Expected fast incremental single-module edit, took ${editMs.toFixed(1)}ms`);
      } else {
        // Clean CI without external LGPL binary: reports missing tool gracefully with 0 crashes.
        const statuses = await ctx.workspace.getAllToolchainStatuses();
        assert.ok(statuses.length >= 1);
        assert.equal(statuses[0].available, false);
      }

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      // Unmount discovered engine plugin -> all providers unwound cleanly!
      for (const rec of list.active) {
        await ctx.pluginLoader.unmountPlugin(rec.id);
      }
      assert.equal(ctx.lsp.getActiveServer('systemverilog'), undefined);
      assert.equal(ctx.lsp.getActiveServer('vhdl'), undefined);
      assert.equal(ctx.diagnostics.listProviders().length, 0);
      assert.equal(ctx.waiver.listProviders().length, 0);

      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1-T3 E2E: ChipInsight waiver syncs VEdit squiggles, Workspace dots, and Hierarchy tree counts via analysis/revisionChanged (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m1-t3-chipinsight-'));
  try {
    const rtlDir = path.join(tmp, 'rtl');
    fs.mkdirSync(rtlDir, { recursive: true });
    const aluPath = path.join(rtlDir, 'alu.sv');
    fs.writeFileSync(
      aluPath,
      '// 中文注释：组合锁存器\nmodule alu(input logic en, input logic d, output logic q);\n  always_comb if (en) q = d;\nendmodule\n',
    );
    fs.writeFileSync(path.join(tmp, 'soc.f'), 'rtl/alu.sv\n');

    const bridge = new ZeroPortHostBridge({ hostBinary: hostBin });
    bridge.start();

    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
      });
      const wsFiber = ctx.use(WorkspacePlugin);
      const edFiber = ctx.use(VEditEditorService);
      const ciFiber = ctx.use(ChipInsightPlugin);
      await wsFiber;
      await edFiber;
      await ciFiber;

      // Stateful engine-neutral mock analysis + waiver + hierarchy provider.
      let findings = [
        {
          id: 'diag-latch-1',
          providerId: 'synth-rtl',
          rule_id: 'RTL-LATCH-01',
          rule_name: 'Inferred Latch',
          tier: 'L2',
          severity: 'Warning',
          message: 'Latch inferred on q',
          span: createSourceSpan1Based({
            file: aluPath,
            start_line: 3,
            start_col: 23,
            end_line: 3,
            end_col: 28,
          }),
          hier_path: 'soc_top.u_alu',
          signal: 'q',
          ast_fingerprint: 'fp-alu-latch-q',
          ref_tags: ['lint'],
          has_quick_fix: false,
          waived_by: null,
        },
      ];
      const waivers = [];

      ctx.diagnostics.registerProvider({
        id: 'synth-rtl',
        displayName: 'Synthetic RTL Engine',
        getDiagnostics: async (q) => {
          const matched = findings.filter(
            (d) =>
              (q.include_waived || !d.waived_by) &&
              (!q.hier_prefix || d.hier_path.startsWith(q.hier_prefix)),
          );
          return { total: matched.length, revision: 1, items: matched.slice(q.offset, q.offset + q.limit) };
        },
      });
      ctx.hierarchy.registerProvider({
        id: 'synth-rtl',
        getTree: async () => [
          {
            module: 'soc_top',
            hierPath: 'soc_top',
            children: ['u_alu'],
            activeFindings: 0,
          },
          {
            module: 'alu',
            hierPath: 'soc_top.u_alu',
            file: aluPath,
            children: [],
            activeFindings: findings.filter((d) => !d.waived_by).length,
          },
        ],
      });
      ctx.waiver.registerProvider({
        id: 'synth-rtl',
        formatLabel: '.synth.toml',
        list: async () => ({
          waivers: [...waivers],
          usages: waivers.map((w) => ({
            waiver_id: w.id,
            hit_count: findings.filter((d) => d.waived_by === w.id).length,
          })),
        }),
        add: async (entry) => {
          waivers.push(entry);
          findings = findings.map((d) =>
            d.rule_id === entry.rule_id && d.hier_path === entry.hier_path
              ? { ...d, waived_by: entry.id }
              : d,
          );
          return {
            ok: true,
            active_findings: findings.filter((d) => !d.waived_by).length,
            waived_findings: findings.filter((d) => Boolean(d.waived_by)).length,
          };
        },
        remove: async (id) => {
          const idx = waivers.findIndex((w) => w.id === id);
          if (idx >= 0) waivers.splice(idx, 1);
          findings = findings.map((d) => (d.waived_by === id ? { ...d, waived_by: null } : d));
          return { removed: idx >= 0, active_findings: findings.filter((d) => !d.waived_by).length };
        },
        audit: async () => ({
          total_findings: findings.length,
          waived_findings: findings.filter((d) => Boolean(d.waived_by)).length,
          active_findings: findings.filter((d) => !d.waived_by).length,
          stale_waivers: waivers.filter((w) => !findings.some((d) => d.waived_by === w.id)),
        }),
      });

      // Open workspace and source file in VEdit, then broadcast initial revision.
      await ctx.command.executeCommand('workspace.open', tmp);
      await ctx.editor.openFile(aluPath);
      ctx.emit('analysis/revisionChanged', {
        providerId: 'synth-rtl',
        revision: 1,
        snapshotId: 'snap-1',
        activeFindings: 1,
        waivedFindings: 0,
        affectedUris: [`file://${aluPath}`],
      });
      await new Promise((r) => setTimeout(r, 30));

      // Before waiver: all 3 neutral UI plugins reflect 1 active warning.
      assert.equal(ctx.editor.getDiagnosticsForUri(aluPath).length, 1);
      let ciState = await ctx.command.executeCommand('chipinsight.refresh');
      assert.equal(ciState.findingsTotal, 1);
      assert.equal(ciState.hierarchyTree[0].rolledUpFindings, 1);
      let filesVm = await ctx.command.executeCommand('workspace.getFilesViewModel');
      const rtlDirNode = filesVm.tree.find((n) => n.name === 'rtl');
      assert.equal(rtlDirNode?.diagnostic.dot, 'warning');

      // Add object-level waiver in ChipInsight -> broadcasts analysis/revisionChanged ->
      // VEdit squiggles, Workspace dots, and Hierarchy tree counts all refresh in lockstep!
      await ctx.command.executeCommand('chipinsight.addWaiver', {
        id: 'W-SIGN-01',
        rule_id: 'RTL-LATCH-01',
        hier_path: 'soc_top.u_alu',
        signal: 'q',
        ast_fingerprint: 'fp-alu-latch-q',
        author: 'ic-engineer',
        reason: 'intentional clock-gating latch',
      });
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        ctx.editor.getDiagnosticsForUri(aluPath).length,
        0,
        'VEdit diagnostic squiggles must clear immediately on waiver revisionChanged',
      );
      ciState = await ctx.command.executeCommand('chipinsight.getState');
      assert.equal(ciState.findingsTotal, 0);
      assert.equal(
        ciState.hierarchyTree[0].rolledUpFindings,
        0,
        'Hierarchy module tree active finding count must drop to 0 immediately',
      );
      filesVm = await ctx.command.executeCommand('workspace.getFilesViewModel');
      assert.equal(
        filesVm.tree.find((n) => n.name === 'rtl')?.diagnostic.dot,
        'clean',
        'Workspace Files tree diagnostic dot must flip to clean immediately',
      );

      // Export SARIF 2.1.0 via zero-port host/fs.writeText and validate persisted file.
      const sarifPath = path.join(tmp, 'signoff.sarif');
      await ctx.command.executeCommand('chipinsight.exportSarif', { outputPath: sarifPath });
      const diskSarif = JSON.parse(fs.readFileSync(sarifPath, 'utf8'));
      assert.equal(diskSarif.version, '2.1.0');
      assert.equal(diskSarif.runs[0].results[0].partialFingerprints['vplatform/astFingerprint/v1'], 'fp-alu-latch-q');
      assert.equal(diskSarif.runs[0].results[0].suppressions?.[0].guid, 'W-SIGN-01');

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await ciFiber.dispose();
      assert.equal(
        ctx.command.listCommands().filter((c) => c.id.startsWith('chipinsight.')).length,
        0,
      );
      await edFiber.dispose();
      await wsFiber.dispose();
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M1-T4 E2E: Search CJK jump/replace, real Git VCS, HostCleanEnv binary-pipe PTY terminal, and default-off FIM (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m1-t4-dev-suite-'));
  try {
    const repoDir = path.join(tmp, 'soc_git');
    fs.mkdirSync(path.join(repoDir, 'rtl'), { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'IC Tester',
      GIT_AUTHOR_EMAIL: 'ic@example.com',
      GIT_COMMITTER_NAME: 'IC Tester',
      GIT_COMMITTER_EMAIL: 'ic@example.com',
    };
    execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['config', 'user.name', 'IC Tester'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['config', 'user.email', 'ic@example.com'], { cwd: repoDir, env: gitEnv });

    const svFile = path.join(repoDir, 'rtl', 'alu.sv');
    // "// 中文注释 wire target_sig;" -> byte col 22, UTF-16 0-based col 13
    fs.writeFileSync(
      svFile,
      '// 中文注释 wire target_sig;\nmodule alu(input logic a, output logic y);\n  assign y = a;\nendmodule\n',
    );
    fs.writeFileSync(path.join(repoDir, 'soc.f'), 'rtl/alu.sv\n');

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      extraEnv: {
        VP_RUNTIME_ROOT: '/opt/vplatform/runtime',
        VP_ENV_SNAPSHOT_TAKEN: '1',
        VP_ORIG_LD_LIBRARY_PATH: '/opt/eda/host_libs',
        LD_LIBRARY_PATH: '/opt/vplatform/runtime/lib',
      },
    });
    bridge.start();

    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
      });
      const wsFiber = ctx.use(WorkspacePlugin);
      const edFiber = ctx.use(VEditEditorService);
      const searchFiber = ctx.use(SearchPlugin, { openPanelOnStart: true });
      const vcsFiber = ctx.use(VcsPlugin, { openPanelOnStart: true });
      const termFiber = ctx.use(TerminalPlugin, { openPanelOnStart: true });
      const fimFiber = ctx.use(FimPlugin);
      await Promise.all([wsFiber, edFiber, searchFiber, vcsFiber, termFiber, fimFiber]);

      await ctx.command.executeCommand('workspace.open', repoDir);

      // 1. Search CJK 0-offset jump + pre-write verified replace.
      const sRes = await ctx.command.executeCommand('search.query', 'target_sig');
      assert.equal(sRes.total, 1);
      await ctx.command.executeCommand('search.openHit', sRes.hits[0]);
      const opened = ctx.editor.getOpenDocuments()[0];
      assert.equal(opened.activeRange?.start.line, 0);
      assert.equal(
        opened.activeRange?.start.character,
        13,
        'Search hit jump on CJK line must land at exact UTF-16 col 13',
      );

      const replace = { query: 'target_sig', replacement: 'clean_sig' };
      await assert.rejects(ctx.command.executeCommand('search.replace', { ...replace, dry_run: false }), /preview/i);
      const preview = await ctx.command.executeCommand('search.replace', replace);
      assert.match(preview.previews[0].sample_before, /target_sig/);
      assert.match(preview.previews[0].sample_after, /clean_sig/);
      const apply = { ...replace, dry_run: false, preview_id: preview.preview_id };
      const original = fs.readFileSync(svFile, 'utf8');
      ctx.editor.updateBuffer(opened.uri, `${original}// unsaved edit\n`);
      await assert.rejects(ctx.command.executeCommand('search.replace', apply), /save or close/i);
      assert.equal(fs.readFileSync(svFile, 'utf8'), original);
      assert.match(ctx.editor.getDocumentText(opened.uri), /unsaved edit/);
      ctx.editor.updateBuffer(opened.uri, original);
      const repRes = await ctx.command.executeCommand('search.replace', apply);
      assert.equal(repRes.files_modified, 1);
      assert.ok(fs.readFileSync(svFile, 'utf8').includes('clean_sig'));
      assert.equal(ctx.editor.getDocumentText(opened.uri), fs.readFileSync(svFile, 'utf8'));

      // 2. Real Git VCS via HostCleanEnv: status -> stage -> commit -> modify -> diff -> confirmation gate.
      let vcsSt = await ctx.command.executeCommand('vcs.status');
      assert.equal(vcsSt.backend, 'git');
      assert.ok(vcsSt.changes.some((c) => c.path.includes('alu.sv')));

      await ctx.command.executeCommand('vcs.write', {
        op: 'git_stage',
        paths: ['rtl/alu.sv', 'soc.f'],
      });
      const commitRes = await ctx.command.executeCommand('vcs.write', {
        op: 'git_commit',
        message: 'feat: initial rtl',
      });
      assert.equal(commitRes.outcome?.success, true);

      fs.writeFileSync(svFile, '// local edit\nmodule alu; endmodule\n');
      const diffRes = await ctx.command.executeCommand('vcs.diff', 'rtl/alu.sv');
      assert.ok(diffRes.patch.includes('local edit'));

      const unconfirmed = await ctx.command.executeCommand('vcs.write', {
        op: 'git_discard',
        paths: ['rtl/alu.sv'],
        confirmed: false,
      });
      assert.equal(unconfirmed.requires_confirmation, true);

      const confirmed = await ctx.command.executeCommand('vcs.write', {
        op: 'git_discard',
        paths: ['rtl/alu.sv'],
        confirmed: true,
      });
      assert.equal(confirmed.outcome?.success, true);
      assert.ok(fs.readFileSync(svFile, 'utf8').includes('clean_sig'));

      // 3. Built-in PTY terminal over zero-copy binary pipes (`fd 3/4`) enforcing HostCleanEnv!
      const ptyInfo = await ctx.command.executeCommand('terminal.spawn', {
        shell: '/bin/sh',
        cols: 100,
        rows: 30,
      });
      assert.equal(ptyInfo.env_mode, 'host-clean');
      assert.equal(ptyInfo.output_channel, 'binary');

      await ctx.command.executeCommand(
        'terminal.write',
        ptyInfo.pty_id,
        'echo "TERM_CLEAN_LD=$LD_LIBRARY_PATH TERM_CLEAN_RT=$VP_RUNTIME_ROOT"; exit 0\n',
      );
      let termOut = '';
      for (let i = 0; i < 40; i += 1) {
        termOut = await ctx.command.executeCommand('terminal.getOutput', ptyInfo.pty_id);
        if (termOut.includes('TERM_CLEAN_LD=/opt/eda/host_libs')) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(
        termOut.includes('TERM_CLEAN_LD=/opt/eda/host_libs TERM_CLEAN_RT='),
        `Terminal PTY must enforce HostCleanEnv over binary pipe, got:\n${termOut}`,
      );
      assert.ok(
        !termOut.includes('/opt/vplatform/runtime/lib'),
        `Terminal PTY must never leak private runtime lib:\n${termOut}`,
      );

      // 4. FIM defaults strictly off (0 network calls).
      const fimSt = await ctx.command.executeCommand('fim.status');
      assert.equal(fimSt.enabled, false);
      assert.equal(fimSt.available, false);

      // 5. Verify 0 TCP listening ports & clean LIFO unmount of all 4 dev-suite plugins!
      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await Promise.all([
        searchFiber.dispose(),
        vcsFiber.dispose(),
        termFiber.dispose(),
        fimFiber.dispose(),
      ]);
      assert.equal(
        ctx.command
          .listCommands()
          .filter(
            (c) =>
              c.id.startsWith('search.') ||
              c.id.startsWith('vcs.') ||
              c.id.startsWith('terminal.') ||
              c.id.startsWith('fim.'),
          ).length,
        0,
      );

      await edFiber.dispose();
      await wsFiber.dispose();
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-T1 E2E: Schematic cone layout (<80ms), CombLoop, anchored fan-in, live X/Z values, and upstream SourceMap CJK jump (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m2-t1-schematic-'));
  try {
    const rtlDir = path.join(tmp, 'build');
    const scalaDir = path.join(tmp, 'src');
    fs.mkdirSync(rtlDir, { recursive: true });
    fs.mkdirSync(scalaDir, { recursive: true });

    const genSv = path.join(rtlDir, 'Alu.sv');
    const upScala = path.join(scalaDir, 'Alu.scala');
    fs.writeFileSync(genSv, 'module Alu(input logic a, output logic y);\n  assign y = a;\nendmodule\n');
    // Line 2 has CJK comment before `io.y := io.a`:
    // "// 中文上游 " -> 3 + 12 + 1 = 16 UTF-8 bytes -> byte col 17 = UTF-16 char col 8
    fs.writeFileSync(upScala, 'class Alu extends Module {\n// 中文上游 io.y := io.a\n}\n');

    const bridge = new ZeroPortHostBridge({ hostBinary: hostBin });
    bridge.start();
    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
        vncCrisp: true,
      });

      const edFiber = ctx.use(VEditEditorService);
      const schFiber = ctx.use(SchematicPlugin, {
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      await Promise.all([edFiber, schFiber]);

      const genSpan = createSourceSpan1Based({
        file: genSv,
        start_line: 2,
        start_col: 3,
        end_line: 2,
        end_col: 15,
      });
      const upstreamSpan = createSourceSpan1Based({
        file: upScala,
        start_line: 2,
        start_col: 17,
        end_line: 2,
        end_col: 28,
      });

      ctx.sourcemap.registerProvider({
        id: 'synth-scala-sourcemap',
        supportsGeneratedFile: (p) => p === genSv,
        mapToUpstream: async () => ({
          generator: 'chisel-firtool',
          generatedSpan: genSpan,
          upstreamSpan,
        }),
      });

      ctx.schematic.registerDataProvider({
        id: 'synth-cone-provider',
        getConeForDiagnostic: async (diagId) => ({
          providerId: 'synth-cone-provider',
          revision: 1,
          diagnostic_id: diagId,
          rule_id: 'COMB_LOOP',
          nodes: [
            {
              id: 'u_alu',
              kind: 'comb_op',
              label: 'AluComb',
              hier_path: 'soc_top.u_alu',
              span: genSpan,
              highlight: 'root_cause',
            },
            {
              id: 'u_fb',
              kind: 'comb_op',
              label: 'FbMux',
              hier_path: 'soc_top.u_fb',
            },
          ],
          edges: [
            { id: 'e_fwd', from: 'u_alu', to: 'u_fb', signal: 'alu_y', width: 8 },
            { id: 'e_back', from: 'u_fb', to: 'u_alu', signal: 'fb_loop', width: 8 },
          ],
        }),
        traceFanIn: async () => ({
          providerId: 'synth-cone-provider',
          revision: 1,
          nodes: [
            { id: 'u_src', kind: 'seq_flop', label: 'in_q', hier_path: 'soc_top.in_q' },
            { id: 'u_alu', kind: 'comb_op', label: 'AluComb', hier_path: 'soc_top.u_alu', span: genSpan },
          ],
          edges: [{ id: 'e_in', from: 'u_src', to: 'u_alu', signal: 'in_a', width: 8 }],
        }),
      });

      // 1. Open fault cone via neutral SchematicService -> detects CombLoop cleanly.
      const layout1 = await ctx.command.executeCommand(
        'schematic.openCone',
        'synth-cone-provider',
        'diag-loop-1',
      );
      assert.equal(layout1.nodes.length, 2);
      assert.equal(layout1.loopNodeCount, 2);
      assert.equal(layout1.loopEdgeCount, 2);
      assert.ok(layout1.layoutDurationMs < 80);
      const aluAnchor = layout1.nodes.find((n) => n.id === 'u_alu');

      // 2. Incremental fan-in preserves u_alu coordinates verbatim (0 px jump).
      const layout2 = await ctx.command.executeCommand('schematic.expandFanIn', 'u_alu');
      assert.equal(layout2.nodes.length, 3);
      const aluAfter = layout2.nodes.find((n) => n.id === 'u_alu');
      assert.equal(aluAfter.x, aluAnchor.x);
      assert.equal(aluAfter.y, aluAnchor.y);

      // 3. Waveform cursor live value annotation marks X-propagation edge cleanly.
      ctx.schematic.annotateLiveValues(99000n, new Map([['in_a', "8'hX5"]]));
      const st = await ctx.command.executeCommand('schematic.getState');
      const inEdge = st.layout.edges.find((e) => e.id === 'e_in');
      assert.equal(inEdge?.liveValue, "8'hX5");
      assert.equal(inEdge?.liveValueState, 'x');

      // 4. Jump from schematic node resolves upstream Scala file + CJK 0-offset UTF-16 column via VEdit!
      const jumpRes = await ctx.command.executeCommand('schematic.jumpToNodeSource', 'u_alu', {
        preferUpstream: true,
      });
      assert.equal(jumpRes.jumped, true);
      assert.equal(jumpRes.usedUpstream, true);
      const openedScala = ctx.editor.getOpenDocuments().find((d) => d.path === upScala);
      assert.ok(openedScala, 'VEdit must open upstream Scala file via host/fs.readText');
      assert.equal(openedScala.activeRange?.start.line, 1);
      assert.equal(openedScala.activeRange?.start.character, 8);

      // 5. Verify 0 TCP listening ports & clean LIFO unmount!
      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await schFiber.dispose();
      assert.equal(
        ctx.command.listCommands().filter((c) => c.id.startsWith('schematic.')).length,
        0,
      );
      await edFiber.dispose();
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-T2 E2E: Graph-RCA folding in ChipInsight + .libdb/constraint hot-reload incrementally refreshes diagnostics & anchored schematic cone (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m2-t2-rca-hotreload-'));
  try {
    fs.mkdirSync(path.join(tmp, 'rtl'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'libs'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'constraints'), { recursive: true });

    const rtlFile = path.join(tmp, 'rtl', 'clk_bridge.sv');
    const libFile = path.join(tmp, 'libs', 'stdcell.libdb');
    const sgdcFile = path.join(tmp, 'constraints', 'clocks.sgdc');
    fs.writeFileSync(rtlFile, 'module clk_bridge(input logic clk, input logic d, output logic q); endmodule\n');
    fs.writeFileSync(libFile, 'SYNTH_LIBDB_REV1');
    fs.writeFileSync(sgdcFile, '# missing clock declaration\n');
    fs.writeFileSync(path.join(tmp, 'soc.f'), 'rtl/clk_bridge.sv\n');
    fs.writeFileSync(
      path.join(tmp, 'vplatform.toml'),
      [
        '[project]',
        'name = "m2_t2_demo"',
        'top_module = "clk_bridge"',
        'filelists = ["soc.f"]',
        'libdb_paths = ["libs/stdcell.libdb"]',
        'constraint_paths = ["constraints/clocks.sgdc"]',
      ].join('\n'),
    );

    const bridge = new ZeroPortHostBridge({ hostBinary: hostBin });
    bridge.start();
    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
        vncCrisp: true,
      });
      const wsFiber = ctx.use(WorkspacePlugin, { openPanelsOnStart: false });
      const ciFiber = ctx.use(ChipInsightPlugin, { openPanelsOnStart: false });
      const schFiber = ctx.use(SchematicPlugin, {
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      await Promise.all([wsFiber, ciFiber, schFiber]);

      let revision = 1;
      let clockDeclared = false;
      const assetsReloadedEvents = [];
      ctx.on('workspace/assetsReloaded', (ev) => assetsReloadedEvents.push(ev));

      const currentFindings = () => {
        if (clockDeclared) {
          return [
            {
              id: 'diag-minor-1',
              providerId: 'synth-rca-engine',
              rule_id: 'STYLE-NAMING',
              rule_name: 'Naming Style',
              tier: 'L1',
              severity: 'Info',
              message: 'clock now constrained cleanly',
              span: createSourceSpan1Based({
                file: rtlFile,
                start_line: 1,
                start_col: 1,
                end_line: 1,
                end_col: 10,
              }),
              hier_path: 'clk_bridge',
              ast_fingerprint: 'fp-minor-1',
              ref_tags: [],
              has_quick_fix: false,
            },
          ];
        }
        return [
          {
            id: 'diag-root-clk',
            providerId: 'synth-rca-engine',
            rule_id: 'CLK-UNCONSTRAINED',
            rule_name: 'Unconstrained Clock',
            tier: 'L3',
            severity: 'Error',
            message: 'Clock clk has no period constraint in clocks.sgdc',
            span: createSourceSpan1Based({
              file: rtlFile,
              start_line: 1,
              start_col: 20,
              end_line: 1,
              end_col: 35,
            }),
            hier_path: 'clk_bridge.clk',
            cluster_id: 'RCA-CLK-01',
            ast_fingerprint: 'fp-clk-root',
            ref_tags: [],
            has_quick_fix: false,
          },
          {
            id: 'diag-derived-cdc-1',
            providerId: 'synth-rca-engine',
            rule_id: 'CDC-UNSYNC',
            rule_name: 'Unsynced CDC Crossing',
            tier: 'L3',
            severity: 'Warning',
            message: 'Derived crossing warning #1 on u_sync1',
            span: createSourceSpan1Based({
              file: rtlFile,
              start_line: 1,
              start_col: 36,
              end_line: 1,
              end_col: 45,
            }),
            hier_path: 'clk_bridge.u_sync1',
            cluster_id: 'RCA-CLK-01',
            ast_fingerprint: 'fp-cdc-1',
            ref_tags: [],
            has_quick_fix: false,
          },
          {
            id: 'diag-derived-cdc-2',
            providerId: 'synth-rca-engine',
            rule_id: 'CDC-UNSYNC',
            rule_name: 'Unsynced CDC Crossing',
            tier: 'L3',
            severity: 'Warning',
            message: 'Derived crossing warning #2 on u_sync2',
            span: createSourceSpan1Based({
              file: rtlFile,
              start_line: 1,
              start_col: 46,
              end_line: 1,
              end_col: 55,
            }),
            hier_path: 'clk_bridge.u_sync2',
            cluster_id: 'RCA-CLK-01',
            ast_fingerprint: 'fp-cdc-2',
            ref_tags: [],
            has_quick_fix: false,
          },
        ];
      };

      ctx.diagnostics.registerProvider({
        id: 'synth-rca-engine',
        displayName: 'Synthetic RCA Engine',
        getDiagnostics: async (q) => {
          const items = currentFindings();
          return { total: items.length, revision, items: items.slice(q.offset, q.offset + q.limit) };
        },
        getRootCauseClusters: async () =>
          clockDeclared
            ? []
            : [
                {
                  providerId: 'synth-rca-engine',
                  cluster_id: 'RCA-CLK-01',
                  root_diagnostic_id: 'diag-root-clk',
                  summary: 'Unconstrained clock drives 2 downstream CDC warnings',
                  derived_count: 2,
                  affected_hier_paths: ['clk_bridge.clk', 'clk_bridge.u_sync1', 'clk_bridge.u_sync2'],
                },
              ],
      });

      ctx.schematic.registerDataProvider({
        id: 'synth-rca-engine',
        getConeForDiagnostic: async (diagId) => ({
          providerId: 'synth-rca-engine',
          revision,
          diagnostic_id: diagId,
          rule_id: 'CLK-UNCONSTRAINED',
          nodes: [
            {
              id: 'u_flop',
              kind: 'seq_flop',
              label: 'sync_ff',
              hier_path: 'clk_bridge.u_sync1',
              clockDomain: clockDeclared ? 'clk_100MHz' : 'unconstrained',
              highlight: clockDeclared ? 'clock_domain' : 'root_cause',
            },
            ...(clockDeclared
              ? []
              : [{ id: 'u_bad_clk', kind: 'net_tie', label: 'missing_clk', hier_path: 'clk_bridge.clk' }]),
          ],
          edges: clockDeclared
            ? []
            : [{ id: 'e_clk', from: 'u_bad_clk', to: 'u_flop', signal: 'clk', width: 1 }],
        }),
      });

      // Simulated engine reaction to workspace/snapshotChanged (re-reads constraints/clocks.sgdc).
      ctx.on('workspace/snapshotChanged', (snap) => {
        const sgdcContent = fs.readFileSync(sgdcFile, 'utf8');
        const nextDeclared = sgdcContent.includes('clock -name clk');
        if (nextDeclared !== clockDeclared) {
          clockDeclared = nextDeclared;
          revision += 1;
          ctx.emit('analysis/revisionChanged', {
            providerId: 'synth-rca-engine',
            revision,
            snapshotId: snap.snapshotId,
            activeFindings: currentFindings().length,
            waivedFindings: 0,
            affectedUris: [`file://${rtlFile}`],
          });
        }
      });

      // 1. Open workspace -> check watched libdb & constraint assets.
      await ctx.command.executeCommand('workspace.open', tmp);
      const projVm = await ctx.command.executeCommand('workspace.getProjectViewModel');
      assert.ok(projVm.watchedAssets.some((a) => a.kind === 'libdb' && a.exists));
      assert.ok(projVm.watchedAssets.some((a) => a.kind === 'constraint' && a.exists));

      // 2. Enable Graph-RCA folding -> 3 findings fold into 1 root-cause row (2 derived hidden).
      let ciState = await ctx.command.executeCommand('chipinsight.setFilter', { groupByCluster: true });
      assert.equal(ciState.findingsTotal, 1);
      assert.equal(ciState.hiddenDerivedCount, 2);
      assert.equal(ciState.visibleRows[0].item.id, 'diag-root-clk');

      // 3. Open fault logic cone -> records initial coordinates of surviving node `u_flop`.
      const coneBefore = await ctx.command.executeCommand(
        'schematic.openCone',
        'synth-rca-engine',
        'diag-root-clk',
      );
      assert.equal(coneBefore.nodes.length, 2);
      const flopBefore = coneBefore.nodes.find((n) => n.id === 'u_flop');

      // 4. Edit constraints/clocks.sgdc on disk & hot-reload -> updates snapshotId, re-runs analysis,
      // refreshes BOTH ChipInsight diagnostics AND anchored Schematic logic cone incrementally!
      fs.writeFileSync(sgdcFile, 'clock -name clk -period 10\n');
      const hotRes = await ctx.command.executeCommand('workspace.checkHotReload');
      assert.equal(hotRes.reloaded, true);
      assert.ok(
        hotRes.changedAssets.some((c) => c.kind === 'constraint' && c.change === 'modified'),
      );
      assert.ok(assetsReloadedEvents.length >= 1);

      await new Promise((r) => setTimeout(r, 40));

      ciState = await ctx.command.executeCommand('chipinsight.getState');
      assert.equal(ciState.findingsTotal, 1);
      assert.equal(ciState.hiddenDerivedCount, 0);
      assert.equal(ciState.visibleRows[0].item.id, 'diag-minor-1');

      const schState = await ctx.command.executeCommand('schematic.getState');
      assert.equal(schState.revisionStale, false, 'cone must incrementally refresh on revisionChanged');
      assert.equal(schState.layout.revision, 2);
      assert.equal(schState.layout.nodes.length, 1);
      const flopAfter = schState.layout.nodes.find((n) => n.id === 'u_flop');
      assert.equal(flopAfter.clockDomain, 'clk_100MHz');
      assert.equal(flopAfter.x, flopBefore.x, 'surviving node X stays anchored during hot-reload refresh');
      assert.equal(flopAfter.y, flopBefore.y, 'surviving node Y stays anchored during hot-reload refresh');

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await Promise.all([wsFiber.dispose(), ciFiber.dispose(), schFiber.dispose()]);
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M2-T3 Full-Stack Zero-Port E2E: plugin-ai-fixer sandbox patch verification, VEdit Diff badge approval, and zero-port MCP bridge', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m2-t3-ai-fixer-e2e-'));
  try {
    const rtlDir = path.join(tmp, 'rtl');
    fs.mkdirSync(rtlDir, { recursive: true });
    const rtlFile = path.join(rtlDir, 'alu_ctrl.sv');
    const latchSource = [
      'module alu_ctrl(',
      '  input  logic en,',
      '  input  logic [7:0] a,',
      '  output logic [7:0] y',
      ');',
      '  always_comb begin',
      '    if (en) begin',
      '      y = a;',
      '    end',
      '  end',
      'endmodule',
      '',
    ].join('\n');
    fs.writeFileSync(rtlFile, latchSource);
    fs.writeFileSync(path.join(tmp, 'rtl.f'), 'rtl/alu_ctrl.sv\n');
    fs.writeFileSync(
      path.join(tmp, 'vplatform.toml'),
      [
        '[project]',
        'name = "m2_t3_ai_fixer_demo"',
        'top_module = "alu_ctrl"',
        'filelists = ["rtl.f"]',
      ].join('\n'),
    );

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      env: { ...process.env, VPLATFORM_DISABLE_AUTO_DISCOVERY: '1' },
    });
    bridge.start();

    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
        vncCrisp: true,
      });
      const receivedPreviews = [];
      let nextDecision = 'accepted';

      const wsFiber = ctx.use(WorkspacePlugin, { openPanelsOnStart: false });
      const edFiber = ctx.use(VEditEditorService, {
        openPanelsOnStart: false,
        diffReviewer: async (req) => {
          receivedPreviews.push(req);
          return nextDecision;
        },
      });
      const schFiber = ctx.use(SchematicPlugin, {
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      const aiFiber = ctx.use(AiFixerPlugin, { openPanelOnStart: false });
      await Promise.all([wsFiber, edFiber, schFiber, aiFiber]);

      const finding = {
        id: 'diag-latch-e2e-1',
        providerId: 'synth-lint-e2e',
        rule_id: 'RTL-LATCH-01',
        rule_name: 'Inferred Latch',
        tier: 'L2',
        severity: 'Error',
        message: "Signal 'y' infers a latch in always_comb",
        span: createSourceSpan1Based({
          file: rtlFile,
          start_line: 8,
          start_col: 7,
          end_line: 8,
          end_col: 13,
        }),
        hier_path: 'alu_ctrl.y',
        signal: 'y',
        cluster_id: 'RCA-LATCH-E2E',
        ast_fingerprint: 'fp-latch-e2e',
        ref_tags: [],
        has_quick_fix: true,
      };

      ctx.diagnostics.registerProvider({
        id: 'synth-lint-e2e',
        getDiagnostics: async (q) => ({
          total: 1,
          revision: 1,
          items: [finding].slice(q.offset, q.offset + q.limit),
        }),
        getRootCauseClusters: async () => [
          {
            providerId: 'synth-lint-e2e',
            cluster_id: 'RCA-LATCH-E2E',
            root_diagnostic_id: finding.id,
            summary: 'Missing default assignment on y infers a latch',
            derived_count: 1,
            affected_hier_paths: ['alu_ctrl.y'],
          },
        ],
      });

      ctx.schematic.registerDataProvider({
        id: 'synth-lint-e2e',
        getConeForDiagnostic: async (diagId) => ({
          providerId: 'synth-lint-e2e',
          revision: 1,
          diagnostic_id: diagId,
          rule_id: 'RTL-LATCH-01',
          nodes: [
            { id: 'u_en', kind: 'port_in', label: 'en', hier_path: 'alu_ctrl.en' },
            { id: 'u_y', kind: 'latch', label: 'y_latch', hier_path: 'alu_ctrl.y', highlight: 'root_cause' },
          ],
          edges: [{ id: 'e_en_y', from: 'u_en', to: 'u_y', signal: 'en', width: 1 }],
        }),
      });

      ctx.ai.registerPatchSandboxVerifier({
        id: 'synth-lint-e2e',
        displayName: 'Neutral RTL Sandbox',
        languageIds: ['systemverilog', 'verilog'],
        verifyPatch: async ({ proposedText, targetRuleIds }) => {
          const hasSyntaxErr = proposedText.includes('BROKEN_SYNTAX');
          const resolvedLatch = proposedText.includes("y = '0;");
          return {
            verifierId: 'synth-lint-e2e',
            verifierName: 'Neutral RTL Sandbox',
            revision: 3,
            passed: !hasSyntaxErr && resolvedLatch,
            resolvedRuleIds: !hasSyntaxErr && resolvedLatch ? (targetRuleIds ?? []) : [],
            newErrorCount: hasSyntaxErr ? 1 : 0,
          };
        },
      });

      await ctx.command.executeCommand('workspace.open', tmp);

      // 1. Failing patch is blocked in memory; zero preview calls & disk file untouched.
      const blocked = await ctx.command.executeCommand('aiFixer.proposeFix', finding.id, {
        proposedText: 'BROKEN_SYNTAX module alu_ctrl;',
      });
      assert.equal(blocked.status, 'verification-failed');
      assert.equal(blocked.verificationBadge?.passed, false);
      assert.equal(blocked.verificationBadge?.newErrorCount, 1);
      assert.equal(receivedPreviews.length, 0);
      assert.equal(fs.readFileSync(rtlFile, 'utf8'), latchSource);

      // 2. Deterministic candidate passes sandbox verification, passes PatchVerificationBadge
      // to VEdit Diff modal, updates live VEdit buffer on approval, and saves atomically to disk.
      nextDecision = 'accepted';
      const applied = await ctx.command.executeCommand('aiFixer.proposeFix', finding.id);
      assert.equal(applied.status, 'applied');
      assert.equal(applied.coneNodeCount, 2);
      assert.equal(applied.coneEdgeCount, 1);
      assert.equal(applied.cluster?.cluster_id, 'RCA-LATCH-E2E');
      assert.equal(receivedPreviews.length, 1);
      assert.equal(receivedPreviews[0].verificationBadge?.passed, true);
      assert.equal(receivedPreviews[0].verificationBadge?.newErrorCount, 0);
      assert.deepEqual(receivedPreviews[0].verificationBadge?.resolvedRuleIds, ['RTL-LATCH-01']);

      const liveText = ctx.editor.getDocumentText(`file://${rtlFile}`);
      assert.ok(liveText?.includes("y = '0;"), 'accepted fix must update live VEdit buffer');
      await ctx.editor.saveDocument(`file://${rtlFile}`);
      const savedText = fs.readFileSync(rtlFile, 'utf8');
      assert.ok(savedText.includes("y = '0;"), 'saved RTL file must persist verified fix');

      // 3. Zero-port MCP Bridge exposes all 6 tools and executes diagnostics, cone, snapshot & verifier calls.
      const mcpList = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
        jsonrpc: '2.0',
        id: 'mcp-1',
        method: 'tools/list',
      });
      assert.equal(mcpList.result.tools.length, 6);

      const mcpCone = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
        jsonrpc: '2.0',
        id: 'mcp-2',
        method: 'tools/call',
        params: {
          name: 'vplatform_get_logic_cone',
          arguments: { diagnostic_id: finding.id },
        },
      });
      assert.equal(mcpCone.result.isError, false);
      const parsedCone = JSON.parse(mcpCone.result.content[0].text);
      assert.equal(parsedCone.nodes.length, 2);

      const mcpSnap = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
        jsonrpc: '2.0',
        id: 'mcp-3',
        method: 'tools/call',
        params: { name: 'vplatform_workspace_snapshot', arguments: {} },
      });
      assert.equal(mcpSnap.result.isError, false);
      const parsedSnap = JSON.parse(mcpSnap.result.content[0].text);
      assert.equal(parsedSnap.active, true);
      assert.equal(parsedSnap.snapshot.topModule, 'alu_ctrl');

      const mcpVerify = await ctx.command.executeCommand('aiFixer.mcpHandleRequest', {
        jsonrpc: '2.0',
        id: 'mcp-4',
        method: 'tools/call',
        params: {
          name: 'vplatform_verify_candidate_patch',
          arguments: {
            uri: `file://${rtlFile}`,
            proposed_text: savedText,
            target_rule_ids: ['RTL-LATCH-01'],
          },
        },
      });
      assert.equal(mcpVerify.result.isError, false);
      const parsedVerify = JSON.parse(mcpVerify.result.content[0].text);
      assert.equal(parsedVerify.verificationBadge.passed, true);
      assert.equal(parsedVerify.verificationBadge.newErrorCount, 0);

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      // 4. Clean LIFO unmount leaves 0 aiFixer.* commands.
      await aiFiber.dispose();
      assert.equal(
        ctx.command.listCommands().filter((c) => c.id.startsWith('aiFixer.')).length,
        0,
      );
      await Promise.all([schFiber.dispose(), edFiber.dispose(), wsFiber.dispose()]);
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M3-T1 Zero-Port 5-FD E2E: host/wave.* indexes VCD via wellen and streams <32KB VPW1 LOD frame over OS fd 4', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m3-t1-wave-e2e-'));
  try {
    const vcdFile = path.join(tmp, 'sim.vcd');
    fs.writeFileSync(
      vcdFile,
      [
        '$date Dec 10 2026 $end',
        '$version VPlatform M3-T1 $end',
        '$timescale 1ns $end',
        '$scope module tb_top $end',
        '$var wire 1 ! clk $end',
        '$scope module dut $end',
        '$var wire 8 " bus [7:0] $end',
        '$upscope $end',
        '$upscope $end',
        '$enddefinitions $end',
        '#0',
        '0!',
        'bxxxxxxxx "',
        '#10',
        '1!',
        'b10100101 "',
        '#20',
        '0!',
        'b1111zzzz "',
        '',
      ].join('\n'),
    );

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      env: { ...process.env, VPLATFORM_DISABLE_AUTO_DISCOVERY: '1' },
    });
    bridge.start();
    try {
      const opened = await bridge.request('host/wave.open', { path: vcdFile });
      assert.equal(opened.format, 'vcd');
      assert.equal(opened.backend_id, 'builtin-wellen');
      assert.equal(opened.max_time_ps, 20000);

      const vals = await bridge.request('host/wave.queryValuesAtTime', {
        session_id: opened.session_id,
        paths: ['soc.bus', 'soc.bus[7:4]'],
        time_ps: '10000',
        scope_map: { rtl_prefix: 'soc', wave_prefix: 'tb_top.dut' },
        format: 'hex',
      });
      assert.equal(vals.values['soc.bus'], '0xA5');
      assert.equal(vals.values['soc.bus[7:4]'], '0xA');

      const receivedFrames = [];
      const streamId = 20042;
      const offBin = bridge.onBinaryFrame((frame) => {
        if (frame.streamId === streamId) receivedFrames.push(frame);
      });

      const lodMeta = await bridge.request('host/wave.queryViewportLod', {
        session_id: opened.session_id,
        paths: ['tb_top.clk', 'soc.bus'],
        start_time_ps: 0,
        end_time_ps: 20000,
        pixel_width: 200,
        scope_map: { rtl_prefix: 'soc', wave_prefix: 'tb_top.dut' },
        stream_id: streamId,
      });
      assert.equal(lodMeta.delivered_via_binary_pipe, true);
      assert.ok(lodMeta.byte_len > 32 && lodMeta.byte_len <= 32768);

      // Wait briefly for OS fd 4 binary pipe delivery to flush into Node stream listener.
      const deadline = Date.now() + 2000;
      while (receivedFrames.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      offBin();
      assert.equal(receivedFrames.length, 1, 'VPW1 LOD binary frame must arrive on OS fd 4');
      assert.equal(receivedFrames[0].payload.length, lodMeta.byte_len);
      assert.equal(
        Buffer.from(receivedFrames[0].payload.subarray(0, 4)).toString('ascii'),
        'VPW1',
        'fd 4 binary payload must start with VPW1 magic',
      );

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      const closed = await bridge.request('host/wave.close', { session_id: opened.session_id });
      assert.equal(closed.closed, true);
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M3-T2 Full-Stack 3-Window Zero-Port E2E: WaveformPlugin WCP + real vp-wave fd 4 LOD back-annotates VEdit & Schematic on Formal/cocotb failure trace', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m3-t2-waveform-e2e-'));
  try {
    const rtlFile = path.join(tmp, 'alu.sv');
    const vcdFile = path.join(tmp, 'cex_trace.vcd');
    fs.writeFileSync(
      rtlFile,
      [
        'module alu(',
        '  input  logic clk,',
        '  output logic [7:0] data,',
        '  output logic err',
        ');',
        '  // formal assertion line 6',
        'endmodule',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      vcdFile,
      [
        '$date Dec 10 2026 $end',
        '$version VPlatform M3-T2 $end',
        '$timescale 1ns $end',
        '$scope module tb_top $end',
        '$var wire 1 ! clk $end',
        '$scope module dut $end',
        '$var wire 8 " data [7:0] $end',
        '$var wire 1 # err $end',
        '$upscope $end',
        '$upscope $end',
        '$enddefinitions $end',
        '#0',
        '0!',
        'bxxxxxxxx "',
        'x#',
        '#10',
        '1!',
        'b10100101 "',
        '0#',
        '#15',
        '0!',
        'b1111zzzz "',
        '1#',
        '#20',
        '1!',
        'b00001111 "',
        '0#',
        '',
      ].join('\n'),
    );

    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      env: { ...process.env, VPLATFORM_DISABLE_AUTO_DISCOVERY: '1' },
    });
    bridge.start();
    try {
      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
        vncCrisp: true,
      });

      const edFiber = ctx.use(VEditEditorService, { openPanelsOnStart: false });
      const schFiber = ctx.use(SchematicPlugin, {
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      const waveFiber = ctx.use(WaveformPlugin, {
        openPanelOnStart: false,
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      await Promise.all([edFiber, schFiber, waveFiber]);

      // Register a synthetic logic cone on Schematic so cursor moves back-annotate Schematic live values!
      ctx.schematic.registerDataProvider({
        id: 'synth-cone',
        getConeForDiagnostic: async (diagId) => ({
          providerId: 'synth-cone',
          revision: 1,
          diagnostic_id: diagId,
          nodes: [
            { id: 'u_data', kind: 'comb_op', label: 'data', hier_path: 'soc_top.data' },
            { id: 'u_err', kind: 'port_out', label: 'err', hier_path: 'soc_top.err' },
          ],
          edges: [{ id: 'e_1', from: 'u_data', to: 'u_err', signal: 'soc_top.data', width: 8 }],
        }),
      });
      await ctx.command.executeCommand('schematic.openCone', 'synth-cone', 'FORMAL-CEX-1');

      // 1. Trigger unified Formal / cocotb failure trace jump @ 15_000ps (15ns: data=0xFZ, err=1).
      const cursorEvents = [];
      ctx.on('waveform/cursorChanged', (ev) => cursorEvents.push(ev));

      await ctx.waveform.openCounterexampleOrFailureTrace({
        source: 'formal',
        wavePath: vcdFile,
        focusTimePs: 15_000n,
        keySignals: [
          { hier_path: 'soc_top.data' },
          { hier_path: 'soc_top.err' },
        ],
        scopeMap: { rtlPrefix: 'soc_top', wavePrefix: 'tb_top.dut' },
        originSpan: createSourceSpan1Based({
          file: rtlFile,
          start_line: 6,
          start_col: 3,
          end_line: 6,
          end_col: 30,
        }),
        diagnosticId: 'FORMAL-CEX-1',
      });

      // Verify Waveform state & real fd 4 VPW1 LOD delivery (< 32KB)
      const waveState = await ctx.command.executeCommand('waveform.getState');
      assert.equal(waveState.format, 'vcd');
      assert.equal(waveState.cursorTimePs, 15_000n);
      assert.ok(waveState.lastLodByteLen > 32 && waveState.lastLodByteLen <= 32_768);
      assert.equal(waveState.cursorValues['soc_top.data'], '0xFZ');
      assert.equal(waveState.cursorValues['soc_top.err'], '1');
      assert.ok(cursorEvents.some((e) => e.timePs === 15_000n));

      // Verify Window 2: Schematic received live X/Z values at 15_000ps!
      const schAnn = ctx.schematic.getLastAnnotations();
      assert.equal(schAnn?.timePs, 15_000n);
      assert.equal(schAnn?.values.get('soc_top.data'), '0xFZ');
      assert.equal(schAnn?.values.get('soc_top.err'), '1');

      // Verify Window 3: VEdit opened originSpan & provides live inlay hints + cursor decorations!
      const openDocs = ctx.editor.getOpenDocuments();
      assert.ok(openDocs.some((d) => d.path === rtlFile));
      const decos = ctx.editor.getDecorations(`file://${rtlFile}`);
      assert.ok(
        decos.some((d) => d.hoverMessage?.includes('data = 0xFZ')),
        'VEdit must display live cursor decoration for data = 0xFZ',
      );

      // 2. Drag cursor via WCP command to 10_000ps (data=0xA5, err=0) -> all 3 windows update in lockstep!
      const wcpResp = await ctx.command.executeCommand('waveform.wcpDispatch', {
        type: 'command',
        command: 'set_cursor',
        timestamp: '10000',
      });
      assert.equal(wcpResp.type, 'event');
      assert.equal(wcpResp.event, 'cursor_set');
      assert.equal(ctx.schematic.getLastAnnotations()?.values.get('soc_top.data'), '0xA5');
      assert.equal(ctx.schematic.getLastAnnotations()?.values.get('soc_top.err'), '0');

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      // 3. Clean LIFO unmount removes all waveform.* commands and provider.
      await waveFiber.dispose();
      assert.equal(ctx.waveform.getProvider(), undefined);
      assert.equal(ctx.command.listCommands().filter((c) => c.id.startsWith('waveform.')).length, 0);
      await Promise.all([schFiber.dispose(), edFiber.dispose()]);
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M3-T3 Remote SSH Multiplexed Stdio E2E: unmodified plugins (Workspace, VEdit, Schematic, Waveform, Terminal PTY) run over RemoteSshTunnelTransport (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);

  // 1. Validate SSH CLI construction & option-injection guards.
  const sshArgs = buildSshCommandArgs({
    host: 'eda-compute-01.internal',
    user: 'icdev',
    port: 2222,
    remoteHostBinary: '/opt/vplatform/bin/vplatform-host',
    remoteVpRoot: '/opt/vplatform',
  });
  assert.ok(sshArgs.includes('-T'));
  assert.ok(sshArgs.includes('ClearAllForwardings=yes'));
  assert.ok(sshArgs.includes('icdev@eda-compute-01.internal'));
  assert.ok(
    sshArgs[sshArgs.length - 1].includes("'/opt/vplatform/bin/vplatform-host' serve --stdio-mux --vp-root '/opt/vplatform'"),
  );
  assert.throws(() => buildSshCommandArgs({ host: '-oProxyCommand=evil' }), /Invalid SSH host/);
  assert.throws(() => buildSshCommandArgs({ host: 'srv1', port: 99999 }), /Invalid SSH port/);
  assert.throws(() => buildSshCommandArgs({ host: 'srv1', identityFile: '-oBad' }), /Invalid SSH identityFile/);

  // 1b. Spawn failure (e.g. missing ssh binary) rejects pending RPC cleanly without uncaught exception.
  const missingTransport = new RemoteSshTunnelTransport({
    command: '/nonexistent/vplatform-missing-ssh-binary',
    args: [],
  });
  let observedSpawnErr = null;
  missingTransport.onError((err) => {
    observedSpawnErr = err;
  });
  missingTransport.start();
  await assert.rejects(
    () => missingTransport.request('host/ping', {}),
    /Remote host spawn failed/,
  );
  assert.ok(observedSpawnErr, 'onError must receive spawn ENOENT error');
  assert.equal(missingTransport.pid, null);
  await missingTransport.shutdown();

  // 2. Run real `vplatform-host serve --stdio-mux` over RemoteSshTunnelTransport with UNMODIFIED plugins!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m3-t3-remote-ssh-e2e-'));
  try {
    const rtlFile = path.join(tmp, 'alu.sv');
    const vcdFile = path.join(tmp, 'remote.vcd');
    fs.writeFileSync(rtlFile, 'module alu(output logic [7:0] data); endmodule\n');
    fs.writeFileSync(path.join(tmp, 'rtl.f'), 'alu.sv\n');
    fs.writeFileSync(
      path.join(tmp, 'vplatform.toml'),
      '[project]\nname = "remote_demo"\ntop_module = "alu"\nfilelists = ["rtl.f"]\n',
    );
    fs.writeFileSync(
      vcdFile,
      [
        '$timescale 1ns $end',
        '$scope module tb $end',
        '$scope module dut $end',
        '$var wire 8 ! data [7:0] $end',
        '$upscope $end',
        '$upscope $end',
        '$enddefinitions $end',
        '#0',
        'b10101100 !',
        '#10',
        'b11110000 !',
        '',
      ].join('\n'),
    );

    const transport = new RemoteSshTunnelTransport({
      command: hostBin,
      args: ['serve', '--stdio-mux'],
      env: { ...process.env, VPLATFORM_DISABLE_AUTO_DISCOVERY: '1' },
    });
    assert.equal(transport.mode, 'remote-ssh-stdio');
    transport.start();

    try {
      const ctx = await createWorkbenchKernel({ transport, vncCrisp: true });
      const wsFiber = ctx.use(WorkspacePlugin, { openPanelsOnStart: false });
      const edFiber = ctx.use(VEditEditorService, { openPanelsOnStart: false });
      const schFiber = ctx.use(SchematicPlugin, {
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      const waveFiber = ctx.use(WaveformPlugin, {
        openPanelOnStart: false,
        scheduleFrame: (cb) => {
          cb();
          return () => {};
        },
      });
      const termFiber = ctx.use(TerminalPlugin, { openPanelOnStart: false });
      await Promise.all([wsFiber, edFiber, schFiber, waveFiber, termFiber]);

      // Workspace plugin works identically over --stdio-mux
      await ctx.command.executeCommand('workspace.open', tmp);
      assert.equal(ctx.workspace.getActiveSnapshot()?.topModule, 'alu');

      // Waveform plugin receives VPW1 binary LOD over single multiplexed stdio pipe & annotates Schematic!
      await ctx.waveform.openCounterexampleOrFailureTrace({
        source: 'simulation',
        wavePath: vcdFile,
        focusTimePs: 10_000n,
        keySignals: [{ hier_path: 'alu.data' }],
        scopeMap: { rtlPrefix: 'alu', wavePrefix: 'tb.dut' },
        originSpan: createSourceSpan1Based({
          file: rtlFile,
          start_line: 1,
          start_col: 1,
          end_line: 1,
          end_col: 10,
        }),
      });
      const waveState = await ctx.command.executeCommand('waveform.getState');
      assert.equal(waveState.cursorValues['alu.data'], '0xF0');
      assert.ok(waveState.lastLodByteLen > 32 && waveState.lastLodByteLen <= 32_768);
      assert.equal(ctx.schematic.getLastAnnotations()?.values.get('alu.data'), '0xF0');

      // Terminal PTY binary stream also flows cleanly over the exact same single multiplexed stdio pipe!
      const ptySession = await ctx.command.executeCommand('terminal.spawn', {
        shell: '/bin/sh',
        cwd: tmp,
        cols: 80,
        rows: 24,
      });
      assert.ok(ptySession.pty_id);
      assert.equal(ptySession.output_channel, 'binary');
      await ctx.command.executeCommand(
        'terminal.write',
        ptySession.pty_id,
        'echo REMOTE_MUX_OK; exit 0\n',
      );
      const deadline = Date.now() + 3000;
      let termOut = '';
      while (Date.now() < deadline) {
        termOut = await ctx.command.executeCommand('terminal.getOutput', ptySession.pty_id);
        if (termOut.includes('REMOTE_MUX_OK')) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(termOut.includes('REMOTE_MUX_OK'), `PTY over --stdio-mux output was: ${termOut}`);

      const ping = await transport.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await Promise.all([
        termFiber.dispose(),
        waveFiber.dispose(),
        schFiber.dispose(),
        edFiber.dispose(),
        wsFiber.dispose(),
      ]);
      await ctx.fiber.dispose();
    } finally {
      await transport.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M4-T1 Out-of-Tree SDK E2E: scaffold -> offline build -> .vpext pack/unpack -> vplatform-host & Cordis dynamic mount (0 TCP ports)', async () => {
  const hostBin = path.join(REPO_ROOT, 'target/release/vplatform-host');
  assert.ok(fs.existsSync(hostBin), `Expected release binary at ${hostBin}`);
  const sdkCli = path.join(REPO_ROOT, 'packages/create-vp-plugin/bin/create-vp-plugin.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-m4-sdk-e2e-'));
  try {
    const pluginSrcDir = path.join(tmp, 'src-repo', 'vp-ext-m4-smoke');
    const archivePath = path.join(tmp, 'dist', 'vp-ext-m4-smoke-0.1.0.vpext');
    const sharedPluginsDir = path.join(tmp, 'shared-nfs-plugins');
    const wsDir = path.join(tmp, 'rtl-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'top.sv'), 'module top(input logic clk); endmodule\n');
    fs.writeFileSync(path.join(wsDir, 'files.f'), 'top.sv\n');
    fs.writeFileSync(
      path.join(wsDir, 'vplatform.toml'),
      '[project]\nname = "sdk-demo"\ntop_module = "top"\nfilelists = ["files.f"]\n',
    );

    // 1. Out-of-tree scaffold, zero-dependency offline build, validate, pack .vpext, unpack into shared NFS dir.
    execFileSync(
      process.execPath,
      [sdkCli, 'init', 'vp-ext-m4-smoke', '--dir', pluginSrcDir, '--with-sourcemap', '--with-task', '--with-waveform'],
      { encoding: 'utf8' },
    );
    execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: pluginSrcDir, encoding: 'utf8' });
    execFileSync(process.execPath, [sdkCli, 'validate', pluginSrcDir], { encoding: 'utf8' });
    execFileSync(process.execPath, [sdkCli, 'pack', pluginSrcDir, '--out', archivePath], {
      encoding: 'utf8',
    });
    execFileSync(process.execPath, [sdkCli, 'unpack', archivePath, '--dest', sharedPluginsDir], {
      encoding: 'utf8',
    });

    // 2. Launch real vplatform-host discovering the unpacked .vpext strictly via $VPLATFORM_PLUGIN_PATH.
    const bridge = new ZeroPortHostBridge({
      hostBinary: hostBin,
      vpRoot: path.join(tmp, 'empty-vproot'),
      extraEnv: { VPLATFORM_PLUGIN_PATH: sharedPluginsDir },
    });
    bridge.start();

    try {
      const report = await bridge.request('host/plugins.list', { refresh: true });
      const rec = report.active.find((p) => p.id === 'vp-ext-m4-smoke');
      assert.ok(rec, 'unpacked .vpext plugin must be discovered via $VPLATFORM_PLUGIN_PATH');
      assert.equal(rec.tier, 'shared-path');
      assert.deepEqual(rec.manifest.services?.consume, [
        'workspace',
        'command',
        'layout',
        'sourcemap',
        'waveform',
        'task',
      ]);

      const ctx = await createWorkbenchKernel({
        transport: wrapBridgeAsHostTransport(bridge),
        pluginResolver: async (discovered) => {
          const entryPath = path.join(discovered.root_dir, discovered.manifest.web.entry);
          const mod = await import(pathToFileURL(entryPath).href);
          return mod.default;
        },
      });
      const wsFiber = ctx.use(WorkspacePlugin, { openPanelsOnStart: false });
      await wsFiber;

      await ctx.command.executeCommand('workspace.open', wsDir);
      ctx.pluginLoader.registerDiscovered(report.active);
      await ctx.pluginLoader.activateForEvent('onProfile:rtl-dev');

      const statuses = ctx.pluginLoader.listStatuses();
      const plugStatus = statuses.find((s) => s.id === 'vp-ext-m4-smoke');
      assert.equal(plugStatus?.state, 'active', `expected active, got ${JSON.stringify(plugStatus)}`);

      // Execute command contributed by the out-of-tree plugin against real WorkspaceService snapshot!
      const summary = await ctx.command.executeCommand('m4Smoke.status');
      assert.equal(summary.pluginId, 'vp-ext-m4-smoke');
      assert.equal(summary.topModule, 'top');
      assert.equal(summary.sourceCount, 1);

      // Hot-unmount cleans up all commands/effects cleanly.
      await ctx.pluginLoader.unmountPlugin('vp-ext-m4-smoke');
      await assert.rejects(() => ctx.command.executeCommand('m4Smoke.status'), /Command not found/);

      const ping = await bridge.request('host/ping', {});
      assert.equal(ping.tcp_listeners, 0);

      await wsFiber.dispose();
      await ctx.fiber.dispose();
    } finally {
      await bridge.shutdown();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
