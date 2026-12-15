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

async function withSvnPanel(request, verify, changes = [{ path: 'rtl/alu.sv', kind: 'modified', staged: false }]) {
  class MiniEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = '';
      this.textContent = '';
      this.title = '';
      this.type = '';
      this.value = '';
      this.placeholder = '';
      this.disabled = false;
      this.checked = false;
      this.rows = 3;
      this.style = {};
      this.children = [];
      this.listeners = new Map();
      this._innerHTML = '';
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this._innerHTML = String(val);
      if (val === '') this.children = [];
    }
    append(...nodes) {
      this.children.push(...nodes);
    }
    setAttribute() {}
    addEventListener(type, fn) {
      let arr = this.listeners.get(type);
      if (!arr) {
        arr = [];
        this.listeners.set(type, arr);
      }
      arr.push(fn);
    }
    async dispatchEvent(type, ev = {}) {
      for (const fn of this.listeners.get(type) ?? []) {
        await fn({ preventDefault() {}, stopPropagation() {}, ...ev });
      }
    }
  }

  const findAll = (el, pred, out = []) => {
    if (pred(el)) out.push(el);
    for (const ch of el.children) findAll(ch, pred, out);
    return out;
  };

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new MiniEl(tag),
    createDocumentFragment: () => new MiniEl('fragment'),
  };
  try {
    const root = new Context();
    const commands = new Map();
    const panelFactories = new Map();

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
            branch: 'trunk',
            changes,
            note: null,
          };
        }
        if (method === 'host/vcs.info') {
          return {
            backend: 'svn',
            working_tree: '/proj/soc',
            branch: 'trunk',
            revision: params.local_file ? 'r9' : 'r10', last_changed_rev: 'r4',
            refs: [],
            remotes: [],
            stashes: [],
          };
        }
        return request(method, params);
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
      registerPanelComponent(name, factory) {
        panelFactories.set(name, factory);
        return () => panelFactories.delete(name);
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
        return () => commands.delete(cmd.id);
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

    const container = new MiniEl('div');
    const disposePanel = panelFactories.get('vcs-panel')(container);
    await root.command.executeCommand('vcs.status');
    await new Promise((r) => setImmediate(r));

    try {
      await verify({ root, container, findAll });
    } finally {
      disposePanel?.();
      await fiber.dispose();
      await root.fiber.dispose();
    }
  } finally {
    globalThis.document = prevDoc;
  }
}

test('VcsPlugin commit drawer settles and resets commitPending when host write rejects', async () => {
  let shouldReject = true;
  let commitAttempts = 0;
  await withSvnPanel((method, params) => {
    if (method === 'host/vcs.write' && params.op === 'svn_commit') {
      commitAttempts += 1;
      if (shouldReject) {
        throw new Error('simulated transport disconnect');
      }
      return {
        requires_confirmation: false,
        outcome: { backend: 'svn', op: 'svn_commit', success: true, stdout: 'Committed r11', stderr: '' },
      };
    }
    return {};
  }, async ({ container, findAll }) => {
    // Open Commit drawer.
    const commitTrigger = findAll(container, (e) => e.tagName === 'BUTTON' && e.textContent === 'Commit…')[0];
    assert.ok(commitTrigger, 'Commit… action button must exist');
    await commitTrigger.dispatchEvent('click');

    // Fill commit message and submit while host write rejects.
    const msgArea = findAll(container, (e) => e.tagName === 'TEXTAREA')[0];
    assert.ok(msgArea, 'Commit message textarea must exist');
    msgArea.value = 'Fix RTL timing';
    await msgArea.dispatchEvent('input');

    const form = findAll(container, (e) => e.tagName === 'FORM')[0];
    await form.dispatchEvent('submit');
    assert.equal(commitAttempts, 1);

    // After rejection, commitPending MUST be cleared so submit button is re-enabled for retry!
    const retryBtn = findAll(container, (e) => e.tagName === 'BUTTON' && e.type === 'submit')[0];
    assert.ok(retryBtn, 'Commit submit button must still be visible after error');
    assert.equal(retryBtn.disabled, false, 'Commit button must not remain permanently disabled after rejection');
    assert.equal(retryBtn.textContent, 'Commit');

    // Retrying after transport recovers succeeds and closes the drawer.
    shouldReject = false;
    const retryForm = findAll(container, (e) => e.tagName === 'FORM')[0];
    await retryForm.dispatchEvent('submit');
    assert.equal(commitAttempts, 2);
    assert.equal(
      findAll(container, (e) => e.className === 'vp-vcs-dialog-drawer').length,
      0,
      'Commit drawer must close after successful retry',
    );
  });
});

test('SVN panel displays working and historical patches until editor.compare is registered', async () => {
  let reads = 0;
  await withSvnPanel((method, params) => {
    if (method === 'host/vcs.diff') {
      reads++;
      return { backend: 'svn', path: params.path, patch: '-old\n+new' + reads, note: null };
    }
    if (method === 'host/vcs.log') return { commits: [], offset: 0 };
    if (method === 'host/vcs.show') {
      return { revision: 'r10', changed_paths: ['rtl/alu.sv'], patch: '+historical', time: 0 };
    }
    throw new Error('Unexpected ' + method);
  }, async ({ root, container, findAll }) => {
    const byText = text => findAll(container, e => e.textContent === text)[0];
    const click = async el => {
      await el.dispatchEvent('click');
      await new Promise(resolve => setImmediate(resolve));
    };
    await click(findAll(container, e => e.className.includes('vp-vcs-change-row'))[0]);
    assert.equal(reads, 1);
    assert.ok(byText('Diff — rtl/alu.sv'));
    assert.match(byText('-old').className, /vp-vcs-diff-del/);
    assert.match(byText('+new1').className, /vp-vcs-diff-add/);
    assert.equal(byText('Compare with BASE'), undefined);
    await click(byText('Refresh'));
    assert.ok(byText('+new2'));

    await click(byText('History'));
    await root.command.executeCommand('vcs.show', 'r10');
    assert.ok(byText('+historical'));
    assert.equal(byText('Compare this revision in VEdit'), undefined);

    root.command.registerCommand({ id: 'editor.compare', handler: () => assert.fail('Unexpected compare') });
    await click(byText('Working tree'));
    await click(byText('Refresh'));
    assert.equal(reads, 2);
    assert.ok(byText('Compare with BASE'));
    assert.equal(byText('+new2'), undefined);
    await click(byText('History'));
    assert.ok(byText('Compare this revision in VEdit'));
    assert.equal(byText('+historical'), undefined);
  });
});

test('SVN conflicts retain manual resolution without advertising an unavailable merge editor', async () => {
  const changes = [{ path: 'rtl/alu.sv', kind: 'conflict', staged: false }];
  await withSvnPanel(() => ({ patch: '', path: 'rtl/alu.sv', note: 'No textual changes' }),
    async ({ root, container, findAll }) => {
      const byText = text => findAll(container, e => e.textContent === text)[0];
      await root.command.executeCommand('vcs.diff', 'rtl/alu.sv');
      assert.ok(byText('rtl/alu.sv: No textual changes'));
      await byText('Resolve…').dispatchEvent('click');
      assert.ok(byText('Accept Working'));
      assert.equal(byText('Open Three-Way Merge…'), undefined);
      assert.equal(byText('Open Three-Way Merge'), undefined);

      root.command.registerCommand({ id: 'editor.compare', handler: () => assert.fail('Unexpected compare') });
      await root.command.executeCommand('vcs.status');
      assert.ok(byText('Open Three-Way Merge…'));
      assert.ok(byText('Open Three-Way Merge'));
    }, changes);
});

test('SVN quick commit scopes add and commit to the selected paths and never submits an empty selection', async () => {
  const writes = [];
  const changes = [
    { path: 'a.sv', kind: 'modified', staged: false },
    { path: 'b.sv', kind: 'modified', staged: false },
    { path: 'new.sv', kind: 'added', untracked: true, staged: false },
  ];
  await withSvnPanel((method, params) => {
    assert.equal(method, 'host/vcs.write');
    writes.push(params);
    return { outcome: { success: true, stdout: 'done' } };
  }, async ({ container, findAll }) => {
    const first = tag => findAll(container, el => el.tagName === tag)[0];
    const toggle = async path => {
      const row = findAll(container, el => el.className.includes('vp-vcs-change-row') && el.title.startsWith(path))[0];
      await findAll(row, el => el.className === 'vp-vcs-select')[0].dispatchEvent('click');
    };
    const msg = first('TEXTAREA');
    msg.value = 'Selected only';
    await msg.dispatchEvent('input');
    await first('FORM').dispatchEvent('submit');
    assert.deepEqual(writes, []);
    for (const path of ['a.sv', 'b.sv', 'new.sv', 'b.sv']) await toggle(path);
    assert.equal(first('TEXTAREA').value, 'Selected only');
    await first('FORM').dispatchEvent('submit');
    assert.deepEqual(writes.map(p => [p.op, p.paths]), [
      ['svn_add', ['new.sv']], ['svn_commit', ['a.sv', 'new.sv']],
    ]);
    assert.equal(writes[1].message, 'Selected only');
    assert.equal(first('TEXTAREA').value, '');
  }, changes);
});

test('SVN project filter removes hidden selections and resolves project paths under a nested workspace', async () => {
  const writes = [];
  await withSvnPanel((_, params) => {
    writes.push(params);
    return { outcome: { success: true, stdout: 'done' } };
  }, async ({ root, container, findAll }) => {
    root.emit('workspace/snapshotChanged', {
      rootDir: '/proj/soc/rtl', sourceFiles: ['/proj/soc/rtl/top.sv'], filelists: [],
    });
    await new Promise(resolve => setImmediate(resolve));
    const buttons = () => findAll(container, el => el.className === 'vp-vcs-select');
    await buttons()[1].dispatchEvent('click');
    const check = findAll(container, e => e.type === 'checkbox')[0];
    check.checked = true;
    await check.dispatchEvent('change');
    assert.equal(buttons().length, 1);
    assert.match(buttons()[0].title, /Include/);
    const msg = findAll(container, el => el.tagName === 'TEXTAREA')[0];
    msg.value = 'project';
    await msg.dispatchEvent('input');
    await findAll(container, el => el.tagName === 'FORM')[0].dispatchEvent('submit');
    assert.equal(writes.length, 0);
  }, ['rtl/top.sv', 'rtl/out.txt'].map(path => ({ path, kind: 'modified', staged: false })));
});

test('SVN file history follows active editor tabs and ignores a slow prior result', async () => {
  const delayed = Promise.withResolvers();
  const paths = [];
  await withSvnPanel((method, params) => {
    assert.equal(method, 'host/vcs.log');
    paths.push(params.path);
    return params.path === 'slow.sv' ? delayed.promise : { commits: [], offset: 0 };
  }, async ({ root }) => {
    await root.command.executeCommand('vcs.fileHistory', 'a.sv');
    for (const f of ['slow.sv', 'fast.sv']) root.emit('editor/activeDocumentChanged', { path: '/proj/soc/' + f });
    delayed.resolve({ commits: [], offset: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(paths, ['a.sv', 'slow.sv', 'fast.sv']);
    assert.equal((await root.command.executeCommand('vcs.getState')).latestFileLog.path, 'fast.sv');
    root.emit('editor/activeDocumentChanged', { path: '/proj/soc2/outside.sv' });
    assert.equal((await root.command.executeCommand('vcs.getState')).latestFileLog, undefined);
  });
});

test('Project History scopes loose files, uses copy source and leaves file history independent', async () => {
  const logs = [], compares = [];
  const commit = { hash: 'r17', short_hash: 'r17', subject: 'copied', author: 'a', time: 1 };
  await withSvnPanel((method, params) => {
    if (method === 'host/vcs.log') {
      logs.push(params);
      return { backend: 'svn', commits: [commit], offset: 0 };
    }
    if (method === 'host/vcs.show') return {
      revision: 'r17', changed_paths: ['A /rtl/loose.sv', 'M /rtl2/unrelated.sv'],
      copy_sources: { '/rtl/loose.sv': ['/outside/original.sv', '8'] },
    };
    if (method === 'host/vcs.svnCompare') { compares.push(params); return { comparison: null, files: [] }; }
    throw new Error(method);
  }, async ({ root, container, findAll }) => {
    const settle = () => new Promise(resolve => setImmediate(resolve));
    root.command.registerCommand({ id: 'editor.compare', handler: () => {} });
    root.emit('workspace/snapshotChanged', { rootDir: '/proj/soc/rtl', sourceFiles: [], filelists: [] });
    await settle();
    const byText = text => findAll(container, e => e.textContent === text)[0];
    await byText('Project History').dispatchEvent('click');
    await settle();
    assert.equal(logs[0].path, 'rtl');
    await root.command.executeCommand('vcs.show', 'r17');
    assert.equal(byText('M /rtl2/unrelated.sv'), undefined);
    await byText('A /rtl/loose.sv ← /outside/original.sv @ r8').dispatchEvent('dblclick');
    assert.equal(compares[0].from, '8');
    assert.equal(compares[0].file.copyFrom, '/outside/original.sv');
    assert.equal(compares[0].path, 'rtl/loose.sv');
    await root.command.executeCommand('vcs.fileHistory', 'rtl/loose.sv');
    const revision = findAll(container, e => e.className === 'vp-vcs-history-file')[0];
    await revision.dispatchEvent('dblclick');
    assert.equal(compares[1].from, 'PREVIOUS');
    await byText('History').dispatchEvent('click');
    await settle();
    assert.equal(logs.at(-1).path, undefined);
  });
});

test('SVN metadata for a selected file is separate from the project and a single click does not open a compare', async () => {
  let compares = 0;
  await withSvnPanel(method => {
    assert.equal(method, 'host/vcs.svnCompare');
    compares++;
    return { comparison: null, files: [] };
  }, async ({ root, container, findAll }) => {
    root.command.registerCommand({ id: 'editor.compare', handler: () => {} });
    await root.command.executeCommand('vcs.info');
    const row = findAll(container, e => e.className.includes('vp-vcs-change-row'))[0];
    await row.dispatchEvent('click');
    await new Promise(resolve => setImmediate(resolve));
    const labels = findAll(container, e => e.className === 'vp-vcs-state-header').map(e => e.textContent);
    assert.match(labels[0], /Project BASE r10/);
    assert.match(labels[1], /alu.sv · BASE r9 · Last changed r4/);
    assert.equal(compares, 0);
    await row.dispatchEvent('dblclick');
    assert.equal(compares, 1);
  });
});

test('SVN quick commit accepts directory properties at the working copy and nested project roots', async () => {
  const writes = [];
  const dirs = ['.', 'rtl', 'other'].map(path => ({ path, is_directory: true, kind: 'modified', staged: false }));
  await withSvnPanel((method, params) => {
    assert.equal(method, 'host/vcs.write');
    writes.push([params.op, params.paths]);
    return { outcome: { success: true, stdout: 'done' } };
  }, async ({ root, container, findAll }) => {
    const first = tag => findAll(container, el => el.tagName === tag)[0];
    const rows = () => findAll(container, el => el.className?.includes('vp-vcs-change-row'));
    const commitDir = async path => {
      const row = rows().find(el => el.title.startsWith(path + ' (Directory properties)'));
      assert.ok(row, 'missing property row for ' + path);
      await findAll(row, el => el.className === 'vp-vcs-select')[0].dispatchEvent('click');
      assert.ok(findAll(container, el => el.textContent === 'Remove selected…')[0].disabled);
      const msg = first('TEXTAREA');
      msg.value = 'ignore generated files';
      await msg.dispatchEvent('input');
      await first('FORM').dispatchEvent('submit');
    };
    await commitDir('.');
    root.emit('workspace/snapshotChanged', {
      rootDir: '/proj/soc/rtl', sourceFiles: ['/proj/soc/rtl/top.sv'], filelists: [],
    });
    await new Promise(resolve => setImmediate(resolve));
    const check = findAll(container, el => el.type === 'checkbox')[0];
    check.checked = true;
    await check.dispatchEvent('change');
    assert.equal(rows().length, 2);
    await commitDir('rtl');
    assert.deepEqual(writes, [['svn_commit', ['.']], ['svn_commit', ['rtl']]]);
  }, [...dirs, { path: 'rtl/top.sv', kind: 'modified', staged: false }]);
});
