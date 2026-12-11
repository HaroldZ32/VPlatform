import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import VcsPlugin, { getVcsActionCapability } from '../dist/index.js';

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

test('VcsPlugin exposes VEdit-aligned SVN capability gating and extended info/show/compare/status events', async () => {
  // 1. SVN capability matrix: Git-only ops disabled with clear tooltips; SVN ops enabled.
  assert.equal(getVcsActionCapability('svn', 'unstage').supported, false);
  assert.equal(getVcsActionCapability('svn', 'workspace').supported, false);
  assert.equal(getVcsActionCapability('svn', 'push').supported, false);
  assert.equal(getVcsActionCapability('svn', 'pull').supported, true);
  assert.equal(getVcsActionCapability('svn', 'pull').label, 'Update');
  assert.equal(getVcsActionCapability('svn', 'cleanup').supported, true);
  assert.equal(getVcsActionCapability('svn', 'resolve').supported, true);
  assert.equal(getVcsActionCapability('svn', 'checkRemote').supported, true);
  assert.equal(getVcsActionCapability('git', 'stage').supported, true);
  assert.equal(getVcsActionCapability('git', 'cleanup').supported, false);

  // 2. Commands vcs.info, vcs.show, vcs.compare, vcs.fileHistory & vcs/statusChanged event.
  const root = new Context();
  const commands = new Map();
  const statusEvents = [];
  root.on('vcs/statusChanged', (ev) => statusEvents.push(ev));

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
          branch: '^/trunk',
          changes: [{ path: 'rtl/alu.sv', kind: 'modified', staged: false, out_of_date: true }],
          note: null,
        };
      }
      if (method === 'host/vcs.info') {
        return {
          backend: 'svn',
          working_tree: '/proj/soc',
          branch: '^/trunk',
          revision: 'r108',
          url: 'https://svn.example.com/soc/trunk',
          repo_root: 'https://svn.example.com/soc',
          uuid: '1111-2222',
          local_branches: [],
          remote_branches: [],
          tags: [],
          remotes: [],
          stashes: [],
        };
      }
      if (method === 'host/vcs.show') {
        return {
          backend: 'svn',
          revision: params.revision,
          author: 'alice',
          email: '',
          time: '2026-12-10',
          message: 'Fix timing',
          changed_paths: ['M /trunk/rtl/alu.sv'],
          patch: '-old\n+new\n',
        };
      }
      if (method === 'host/vcs.compare') {
        return {
          backend: 'svn',
          path: `${params.from_rev}..${params.to_rev}`,
          patch: '-a\n+b\n',
        };
      }
      if (method === 'host/vcs.log') {
        return {
          backend: 'svn',
          entries: [
            {
              revision: 'r108',
              author: 'alice',
              time: '2026-12-10',
              subject: `History for ${params.path ?? 'repo'}`,
            },
          ],
          has_more: false,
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
    openPanel() {
      return () => {};
    }
    closePanel() {}
    listPanels() {
      return [];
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

  const fiber = root.use(VcsPlugin, { openPanelOnStart: false });
  await fiber;

  await root.command.executeCommand('vcs.status');
  assert.equal(statusEvents.length, 1);
  assert.equal(statusEvents[0].backend, 'svn');
  assert.equal(statusEvents[0].changeCount, 1);

  const info = await root.command.executeCommand('vcs.info');
  assert.equal(info.revision, 'r108');

  const detail = await root.command.executeCommand('vcs.show', 'r108');
  assert.equal(detail.author, 'alice');
  assert.match(detail.patch, /\+new/);

  const cmp = await root.command.executeCommand('vcs.compare', 'r100', 'r108');
  assert.match(cmp.patch, /\+b/);

  const hist = await root.command.executeCommand('vcs.fileHistory', 'rtl/alu.sv');
  assert.match(hist.entries[0].subject, /rtl\/alu\.sv/);

  await fiber.dispose();
  await root.fiber.dispose();
});
