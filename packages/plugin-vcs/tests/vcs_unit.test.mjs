import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import VcsPlugin from '../dist/index.js';

test('VcsPlugin handles Git/SVN status, diff, irreversible confirmation gate, and clean LIFO unmount', async () => {
  const root = new Context();
  const commands = new Map();
  const panels = new Map();
  let discarded = false;

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      if (method === 'host/vcs.status') {
        return {
          backend: 'svn',
          working_tree: '/proj/soc',
          branch: null,
          changes: discarded ? [] : [{ path: 'rtl/alu.sv', kind: 'modified', staged: false }],
          note: null,
        };
      }
      if (method === 'host/vcs.diff') {
        return { backend: 'svn', path: params.path, patch: '-old\n+new\n', note: null };
      }
      if (method === 'host/vcs.write') {
        if (params.op === 'svn_revert' && !params.confirmed) {
          return {
            requires_confirmation: true,
            op: 'svn_revert',
            prompt: 'Revert local Subversion modifications permanently?',
          };
        }
        discarded = true;
        return {
          requires_confirmation: false,
          outcome: { backend: 'svn', op: params.op, success: true, stdout: '', stderr: '' },
        };
      }
      throw new Error(`unexpected ${method}`);
    }
    notify() {}
    onNotification() {
      return () => {};
    }
    openBinaryStream() {
      return { write() {}, close() {} };
    }
  }

  class MockLayout extends Service {
    constructor(ctx) {
      super(ctx, 'layout');
    }
    registerPanelComponent() {
      return () => {};
    }
    openPanel(spec) {
      panels.set(spec.id, spec);
      const off = () => panels.delete(spec.id);
      this.ctx.effect(() => off);
      return off;
    }
    closePanel(id) {
      panels.delete(id);
    }
    listPanels() {
      return Array.from(panels.values());
    }
    setVncCrispMode() {}
    isVncCrispMode() {
      return false;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }

  class MockCommand extends Service {
    constructor(ctx) {
      super(ctx, 'command');
    }
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      const off = () => commands.delete(cmd.id);
      this.ctx.effect(() => off);
      return off;
    }
    async executeCommand(id, ...args) {
      return commands.get(id).handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }

  await root.use(MockTransport);
  await root.use(MockLayout);
  await root.use(MockCommand);

  const fiber = root.use(VcsPlugin, { openPanelOnStart: true });
  await fiber;

  const st = await root.command.executeCommand('vcs.status');
  assert.equal(st.backend, 'svn');
  assert.equal(st.changes.length, 1);

  const diff = await root.command.executeCommand('vcs.diff', 'rtl/alu.sv');
  assert.match(diff.patch, /\+new/);

  // Unconfirmed irreversible svn_revert pauses with pendingConfirm metadata.
  const pending = await root.command.executeCommand('vcs.write', {
    op: 'svn_revert',
    paths: ['rtl/alu.sv'],
    confirmed: false,
  });
  assert.equal(pending.requires_confirmation, true);
  assert.ok((await root.command.executeCommand('vcs.getState')).pendingConfirm);

  // Confirmed svn_revert succeeds and refreshes status to 0 changes.
  const done = await root.command.executeCommand('vcs.write', {
    op: 'svn_revert',
    paths: ['rtl/alu.sv'],
    confirmed: true,
  });
  assert.equal(done.requires_confirmation, false);
  assert.equal((await root.command.executeCommand('vcs.getState')).latestStatus.changes.length, 0);

  await fiber.dispose();
  assert.equal(panels.size, 0);
  assert.equal(commands.size, 0);
  await root.fiber.dispose();
});
