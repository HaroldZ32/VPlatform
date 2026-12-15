import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';
import WorkspacePlugin, {
  buildFilesTreeViewModel,
  buildProjectPanelViewModel,
} from '../dist/index.js';
import {
  buildScopedFilelistRows,
  flattenVisibleFilesTree,
  reorderScopedFilelist,
} from '../dist/panels.js';

test('buildFilesTreeViewModel groups external IP under From filelist (N) and rolls up active diagnostics', () => {
  const snapshot = {
    snapshotId: 'snap-1',
    targetName: 'lint',
    kind: 'lint',
    rootDir: '/proj/soc',
    topModule: 'soc_top',
    paramOverrides: {},
    filelists: ['/proj/soc/rtl/soc.f'],
    sourceFiles: ['/proj/soc/rtl/alu.sv', '/proj/soc/rtl/top.sv', '/shared/ip/axi.sv'],
    externalFiles: ['/shared/ip/axi.sv'],
    includeDirs: ['/proj/soc/inc'],
    defines: ['SYNTHESIS'],
    libdbPaths: [],
    constraintPaths: [],
    policyPaths: [],
    waiverPaths: [],
    variables: { IP_ROOT: '/shared/ip' },
    missingVariables: [],
    diagnostics: [],
  };

  const listing = {
    rootDir: '/proj/soc',
    filelistCount: 3,
    externalFiles: ['/shared/ip/axi.sv'],
    tree: [
      {
        name: 'rtl',
        path: '/proj/soc/rtl',
        isDir: true,
        inFilelist: true,
        children: [
          { name: 'alu.sv', path: '/proj/soc/rtl/alu.sv', isDir: false, inFilelist: true },
          { name: 'top.sv', path: '/proj/soc/rtl/top.sv', isDir: false, inFilelist: true },
        ],
      },
    ],
  };

  const diagnostics = [
    {
      id: 'd1',
      providerId: 'mock-lint',
      rule_id: 'COMB-LOOP',
      rule_name: 'Combinational Loop',
      tier: 'L3',
      severity: 'Error',
      message: 'Combinational loop detected',
      span: createSourceSpan1Based({
        file: '/proj/soc/rtl/alu.sv',
        start_line: 10,
        start_col: 1,
        end_line: 10,
        end_col: 20,
      }),
      hier_path: 'soc_top.u_alu',
      ast_fingerprint: 'fp-1',
      waived_by: null,
      ref_tags: [],
      has_quick_fix: false,
    },
    {
      id: 'd2',
      providerId: 'mock-lint',
      rule_id: 'WAIVED-WARN',
      rule_name: 'Waived Warning',
      tier: 'L1',
      severity: 'Warning',
      message: 'Waived warning must not trigger dot',
      span: createSourceSpan1Based({
        file: '/proj/soc/rtl/top.sv',
        start_line: 5,
        start_col: 1,
        end_line: 5,
        end_col: 8,
      }),
      hier_path: 'soc_top',
      ast_fingerprint: 'fp-2',
      waived_by: 'W-001',
      ref_tags: [],
      has_quick_fix: false,
    },
    {
      id: 'd3',
      providerId: 'mock-lint',
      rule_id: 'EXT-WARN',
      rule_name: 'Width Mismatch',
      tier: 'L2',
      severity: 'Warning',
      message: 'External IP width mismatch',
      span: createSourceSpan1Based({
        file: '/shared/ip/axi.sv',
        start_line: 42,
        start_col: 1,
        end_line: 42,
        end_col: 15,
      }),
      hier_path: 'soc_top.u_axi',
      ast_fingerprint: 'fp-3',
      waived_by: null,
      ref_tags: [],
      has_quick_fix: false,
    },
  ];

  const filesVm = buildFilesTreeViewModel(snapshot, listing, diagnostics);
  assert.equal(filesVm.fromFilelistLabel, 'From filelist (1)');
  assert.equal(filesVm.externalFiles.length, 1);
  assert.equal(filesVm.externalFiles[0].displayName, 'axi.sv');
  assert.equal(filesVm.externalFiles[0].diagnostic.dot, 'warning');
  assert.equal(filesVm.externalFiles[0].diagnostic.warningCount, 1);

  assert.equal(filesVm.tree[0].name, 'rtl');
  assert.equal(filesVm.tree[0].diagnostic.dot, 'error');
  assert.equal(filesVm.tree[0].diagnostic.errorCount, 1);
  assert.equal(filesVm.tree[0].children[0].diagnostic.dot, 'error');
  assert.equal(filesVm.tree[0].children[1].diagnostic.dot, 'clean');

  const projVm = buildProjectPanelViewModel(
    snapshot,
    [{ name: 'lint', kind: 'lint', topModule: 'soc_top' }],
    [
      {
        providerId: 'mock-tool',
        tool: 'rtl-analyzer',
        available: true,
        source: 'platform-bundled',
        note: 'ok',
      },
    ],
  );
  assert.equal(projVm.hasWorkspace, true);
  assert.equal(projVm.sourceCount, 3);
  assert.equal(projVm.externalCount, 1);
  assert.equal(projVm.toolchainStatuses.length, 1);
});

test('WorkspacePlugin mounts with zero kernel privilege and LIFO-disposes all panels/commands', async () => {
  const root = new Context();

  const commands = new Map();
  const panels = new Map();
  const components = new Map();

  class MockCommandService extends Service {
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
      const cmd = commands.get(id);
      if (!cmd) throw new Error(`missing command ${id}`);
      return cmd.handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }

  class MockLayoutService extends Service {
    constructor(ctx) {
      super(ctx, 'layout');
    }
    registerPanelComponent(name, factory) {
      components.set(name, factory);
      const off = () => components.delete(name);
      this.ctx.effect(() => off);
      return off;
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

  let currentSnap;
  class MockWorkspaceService extends Service {
    constructor(ctx) {
      super(ctx, 'workspace');
    }
    getActiveSnapshot() {
      return currentSnap;
    }
    setActiveSnapshot(s) {
      currentSnap = s;
    }
    getTargets() {
      return [{ name: 'lint', kind: 'lint', topModule: 'top' }];
    }
    async openWorkspace(rootDir) {
      currentSnap = {
        snapshotId: 'snap-open',
        targetName: 'lint',
        kind: 'lint',
        rootDir,
        topModule: 'top',
        paramOverrides: {},
        filelists: [`${rootDir}/top.f`],
        sourceFiles: [`${rootDir}/top.sv`],
        externalFiles: [],
        includeDirs: [],
        defines: [],
        libdbPaths: [],
        constraintPaths: [],
        policyPaths: [],
        waiverPaths: [],
        variables: {},
        missingVariables: ['IP_ROOT'],
        diagnostics: [],
      };
      return {
        snapshot: currentSnap,
        targets: this.getTargets(),
        rootSource: 'vplatform_toml',
        configWarnings: [],
        provenance: [],
      };
    }
    async switchTarget(targetName) {
      currentSnap = { ...currentSnap, targetName, snapshotId: `snap-${targetName}` };
      return currentSnap;
    }
    async reload() {
      return currentSnap;
    }
    async updateVariables(vars) {
      currentSnap = {
        ...currentSnap,
        snapshotId: 'snap-resolved',
        variables: { ...currentSnap.variables, ...vars },
        missingVariables: [],
        externalFiles: [`${vars.IP_ROOT}/ip.sv`],
        sourceFiles: [...currentSnap.sourceFiles, `${vars.IP_ROOT}/ip.sv`],
      };
      return currentSnap;
    }
    async listFiles() {
      return {
        rootDir: currentSnap.rootDir,
        tree: [],
        externalFiles: currentSnap.externalFiles,
        filelistCount: currentSnap.sourceFiles.length,
      };
    }
    registerToolchainStatusProvider() {
      return () => {};
    }
    async getAllToolchainStatuses() {
      return [];
    }
  }

  class MockDiagnosticsService extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider() {
      return () => {};
    }
    listProviders() {
      return [];
    }
    async queryDiagnostics() {
      return { total: 0, items: [] };
    }
    async getRootCauseClusters() {
      return [];
    }
  }

  await root.use(MockCommandService);
  await root.use(MockLayoutService);
  await root.use(MockWorkspaceService);
  await root.use(MockDiagnosticsService);

  const fiber = root.use(WorkspacePlugin);
  await fiber;

  assert.equal(panels.size, 2);
  assert.ok(commands.has('workspace.open'));
  assert.ok(commands.has('workspace.resolveMissingVariables'));

  await commands.get('workspace.open').handler('/tmp/demo_soc');
  let projVm = await commands.get('workspace.getProjectViewModel').handler();
  assert.deepEqual(projVm.missingVariables, ['IP_ROOT']);

  await commands.get('workspace.resolveMissingVariables').handler({ IP_ROOT: '/ext/ip' });
  projVm = await commands.get('workspace.getProjectViewModel').handler();
  assert.deepEqual(projVm.missingVariables, []);

  const filesVm = await commands.get('workspace.getFilesViewModel').handler();
  assert.equal(filesVm.fromFilelistLabel, 'From filelist (1)');
  assert.equal(filesVm.externalFiles[0].fullPath, '/ext/ip/ip.sv');

  // Unmount unwinds 100% of plugin registrations.
  await fiber.dispose();
  assert.equal(panels.size, 0);
  assert.equal(commands.size, 0);
  assert.equal(components.size, 0);

  await root.fiber.dispose();
});

test('WorkspacePlugin synchronizes pre-existing workspace & diagnostics immediately upon activation', async () => {
  const root = new Context();
  let listFilesCalls = 0;
  let queryDiagCalls = 0;

  const existingSnap = {
    snapshotId: 'snap-preloaded',
    targetName: 'lint',
    kind: 'lint',
    rootDir: '/proj/preloaded',
    topModule: 'top',
    paramOverrides: {},
    filelists: ['/proj/preloaded/top.f'],
    sourceFiles: ['/proj/preloaded/rtl/top.sv'],
    externalFiles: [],
    includeDirs: [],
    defines: [],
    libdbPaths: [],
    constraintPaths: [],
    policyPaths: [],
    waiverPaths: [],
    variables: {},
    missingVariables: [],
    diagnostics: [],
  };

  class PreloadedCommandService extends Service {
    constructor(ctx) {
      super(ctx, 'command');
    }
    registerCommand() {
      return () => {};
    }
    async executeCommand() {}
    listCommands() {
      return [];
    }
  }
  class PreloadedLayoutService extends Service {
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
  class PreloadedWorkspaceService extends Service {
    constructor(ctx) {
      super(ctx, 'workspace');
    }
    getActiveSnapshot() {
      return existingSnap;
    }
    setActiveSnapshot() {}
    getTargets() {
      return [{ name: 'lint', kind: 'lint', topModule: 'top' }];
    }
    async openWorkspace() {
      throw new Error('unused');
    }
    async switchTarget() {
      return existingSnap;
    }
    async reload() {
      return existingSnap;
    }
    async updateVariables() {
      return existingSnap;
    }
    async listFiles() {
      listFilesCalls += 1;
      return {
        rootDir: existingSnap.rootDir,
        tree: [
          {
            name: 'rtl',
            path: '/proj/preloaded/rtl',
            isDir: true,
            inFilelist: true,
            children: [
              {
                name: 'top.sv',
                path: '/proj/preloaded/rtl/top.sv',
                isDir: false,
                inFilelist: true,
              },
            ],
          },
        ],
        externalFiles: [],
        filelistCount: 1,
      };
    }
    registerToolchainStatusProvider() {
      return () => {};
    }
    async getAllToolchainStatuses() {
      return [];
    }
  }
  class PreloadedDiagService extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider() {
      return () => {};
    }
    listProviders() {
      return [];
    }
    async queryDiagnostics() {
      queryDiagCalls += 1;
      return {
        total: 1,
        items: [
          {
            id: 'pre-1',
            providerId: 'mock',
            rule_id: 'R1',
            rule_name: 'Rule 1',
            tier: 'L1',
            severity: 'Error',
            message: 'pre-existing error',
            span: createSourceSpan1Based({
              file: '/proj/preloaded/rtl/top.sv',
              start_line: 1,
              start_col: 1,
              end_line: 1,
              end_col: 5,
            }),
            hier_path: 'top',
            ast_fingerprint: 'fp',
            waived_by: null,
            ref_tags: [],
            has_quick_fix: false,
          },
        ],
      };
    }
    async getRootCauseClusters() {
      return [];
    }
  }

  await root.use(PreloadedCommandService);
  await root.use(PreloadedLayoutService);
  await root.use(PreloadedWorkspaceService);
  await root.use(PreloadedDiagService);

  const fiber = root.use(WorkspacePlugin);
  await fiber;
  // Let the initial async syncAll() microtasks settle without any command or bus event.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(listFilesCalls, 1, 'must synchronize existing workspace file tree on activation');
  assert.equal(queryDiagCalls, 1, 'must synchronize existing diagnostics on activation');

  await fiber.dispose();
  await root.fiber.dispose();
});

test('flattenVisibleFilesTree defaults to collapsed depth-1 and expands only opted-in dirs', () => {
  const vm = buildFilesTreeViewModel(
    undefined,
    {
      rootDir: '/proj/soc',
      filelistCount: 1,
      externalFiles: [],
      tree: [
        {
          name: 'rtl',
          path: '/proj/soc/rtl',
          isDir: true,
          inFilelist: true,
          hasChildren: true,
          children: [
            { name: 'alu.sv', path: '/proj/soc/rtl/alu.sv', isDir: false, inFilelist: true },
          ],
        },
        {
          name: 'tb',
          path: '/proj/soc/tb',
          isDir: true,
          inFilelist: false,
          hasChildren: true,
          children: [],
        },
      ],
    },
    [],
    {
      loadedDirs: new Map([
        [
          '/proj/soc/tb',
          [{ name: 'tb_top.sv', path: '/proj/soc/tb/tb_top.sv', isDir: false, inFilelist: false }],
        ],
      ]),
      vcsByAbsPath: new Map([['/proj/soc/rtl/alu.sv', 'M']]),
    },
  );

  const rowNames = (rows) => rows.map((r) => ('node' in r ? r.node.name : r.kind));

  // Empty expandedDirs -> ONLY top-level directories are visible (collapsed by default!).
  const collapsed = flattenVisibleFilesTree(vm, {
    expandedDirs: new Set(),
    loadingDirs: new Set(),
    externalExpanded: false,
    filterText: '',
  });
  assert.deepEqual(rowNames(collapsed), ['rtl', 'tb']);

  // Expanding 'rtl' reveals alu.sv with its VCS badge, while 'tb' stays collapsed.
  const expandedRtl = flattenVisibleFilesTree(vm, {
    expandedDirs: new Set(['/proj/soc/rtl']),
    loadingDirs: new Set(),
    externalExpanded: false,
    filterText: '',
  });
  assert.deepEqual(rowNames(expandedRtl), ['rtl', 'alu.sv', 'tb']);
  assert.equal(expandedRtl[1].kind === 'file' ? expandedRtl[1].node.vcsBadge : undefined, 'M');

  // Expanding lazy-loaded 'tb' reveals child merged from loadedDirs.
  const expandedTb = flattenVisibleFilesTree(vm, {
    expandedDirs: new Set(['/proj/soc/tb']),
    loadingDirs: new Set(),
    externalExpanded: false,
    filterText: '',
  });
  assert.deepEqual(rowNames(expandedTb), ['rtl', 'tb', 'tb_top.sv']);
});

test('WorkspacePlugin multi-filelist commands forward import, reorder, and remove to WorkspaceService', async () => {
  const root = new Context();
  const commands = new Map();
  let filelists = ['rtl/a.f'];

  class CmdSvc extends Service {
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

  class LayoutSvc extends Service {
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

  class DiagSvc extends Service {
    constructor(ctx) {
      super(ctx, 'diagnostics');
    }
    registerProvider() {
      return () => {};
    }
    listProviders() {
      return [];
    }
    async queryDiagnostics() {
      return { total: 0, revision: 1, items: [] };
    }
    async getRootCauseClusters() {
      return [];
    }
  }

  const makeSnap = () => ({
    snapshotId: `snap-${filelists.join(',')}`,
    targetName: 'default',
    kind: 'lint',
    rootDir: '/proj/fl',
    paramOverrides: {},
    filelists: [...filelists],
    sourceFiles: [],
    externalFiles: [],
    includeDirs: [],
    defines: [],
    libdbPaths: [],
    constraintPaths: [],
    policyPaths: [],
    waiverPaths: [],
    variables: {},
    missingVariables: [],
    diagnostics: [],
  });

  class WsSvc extends Service {
    constructor(ctx) {
      super(ctx, 'workspace');
    }
    getActiveSnapshot() {
      return makeSnap();
    }
    async listFiles() {
      return { rootDir: '/proj/fl', filelistCount: 0, externalFiles: [], tree: [] };
    }
    async importFilelists(paths, scope = 'project', persist = true) {
      for (const p of paths) {
        if (!filelists.includes(p)) filelists.push(p);
      }
      return {
        persisted: persist,
        added: paths,
        targets: [],
        snapshot: makeSnap(),
      };
    }
    async setFilelists(paths, scope = 'project', persist = true) {
      filelists = [...paths];
      return {
        persisted: persist,
        added: [],
        targets: [],
        snapshot: makeSnap(),
      };
    }
    async removeFilelist(p, scope = 'project', persist = true) {
      filelists = filelists.filter((x) => x !== p);
      return {
        persisted: persist,
        added: [],
        targets: [],
        snapshot: makeSnap(),
      };
    }
  }

  await root.use(CmdSvc);
  await root.use(LayoutSvc);
  await root.use(DiagSvc);
  await root.use(WsSvc);

  const fiber = root.use(WorkspacePlugin);
  await fiber;

  const r1 = await root.command.executeCommand('workspace.importFilelists', ['rtl/b.f', 'tb/sim.f']);
  assert.deepEqual(r1.snapshot.filelists, ['rtl/a.f', 'rtl/b.f', 'tb/sim.f']);

  const r2 = await root.command.executeCommand('workspace.setFilelists', ['tb/sim.f', 'rtl/a.f']);
  assert.deepEqual(r2.snapshot.filelists, ['tb/sim.f', 'rtl/a.f']);

  const r3 = await root.command.executeCommand('workspace.removeFilelist', 'tb/sim.f');
  assert.deepEqual(r3.snapshot.filelists, ['rtl/a.f']);

  await fiber.dispose();
  await root.fiber.dispose();
});

test('auto filelist rows reorder only discovered entry points, keeping -F includes nested', () => {
  const entries = ['/proj/design.f', '/proj/test.F'];
  const vm = buildProjectPanelViewModel({
    rootDir: '/proj',
    filelists: [entries[0], '/proj/sub/rtl.f', entries[1]],
    autoFilelists: entries,
    projectFilelists: [],
    targetFilelists: [],
    sourceFiles: [],
    externalFiles: [],
  }, []);

  const rows = buildScopedFilelistRows(vm);
  assert.deepEqual(rows.map(row => row.path), entries);
  assert.equal(rows[0].scopeLabel, 'Auto');
  assert.deepEqual(reorderScopedFilelist(rows[0], 1), {
    scope: 'project',
    nextPaths: [entries[1], entries[0]],
  });
});

test('scoped filelist rows reorder only within their owning scope without leaking target filelists into project', () => {
  const vm = buildProjectPanelViewModel(
    {
      snapshotId: 'snap-scoped',
      targetName: 'sim',
      kind: 'sim',
      rootDir: '/proj/soc',
      paramOverrides: {},
      filelists: ['/proj/soc/rtl/core.f', '/proj/soc/tb/sim_a.f', '/proj/soc/tb/sim_b.f'],
      projectFilelists: ['/proj/soc/rtl/core.f'],
      targetFilelists: ['/proj/soc/tb/sim_a.f', '/proj/soc/tb/sim_b.f'],
      sourceFiles: [],
      externalFiles: [],
      includeDirs: [],
      defines: [],
      libdbPaths: [],
      constraintPaths: [],
      policyPaths: [],
      waiverPaths: [],
      variables: {},
      missingVariables: [],
      diagnostics: [],
    },
    [{ name: 'sim', kind: 'sim' }],
  );

  const rows = buildScopedFilelistRows(vm);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].scope, 'project');
  assert.equal(rows[1].scope, 'target');
  assert.equal(rows[2].scope, 'target');

  // Project has only 1 filelist -> neither move-up nor move-down is permitted (never drags target filelists into project).
  assert.equal(reorderScopedFilelist(rows[0], -1), undefined);
  assert.equal(reorderScopedFilelist(rows[0], 1), undefined);

  // Target row 0 cannot move up into project scope; moving down swaps ONLY target filelists under 'target' scope.
  assert.equal(reorderScopedFilelist(rows[1], -1), undefined);
  const movedTarget = reorderScopedFilelist(rows[1], 1);
  assert.deepEqual(movedTarget, {
    scope: 'target',
    nextPaths: ['/proj/soc/tb/sim_b.f', '/proj/soc/tb/sim_a.f'],
  });
});

test('WorkspacePlugin refreshes expanded directories and reveals the chosen folder despite late previews', async () => {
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
      this.hidden = false;
      this.scrollTop = 0;
      this.clientHeight = 400;
      this.style = {};
      this.dataset = {};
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
      for (const node of nodes) node.parentNode = this;
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = [...nodes];
    }
    setAttribute() {}
    focus() {}
    select() {}
    addEventListener(type, fn) {
      let arr = this.listeners.get(type);
      if (!arr) {
        arr = [];
        this.listeners.set(type, arr);
      }
      arr.push(fn);
    }
    dispatchEvent(type, ev = {}) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ preventDefault() {}, stopPropagation() {}, ...ev });
      }
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => new MiniEl(tag) };
  try {
    const root = new Context();
    const commands = new Map();
    const panelFactories = new Map();
    let dirVersion = 1;
    let listDirCalls = 0;
    let rootReads = 0;
    let previewReads = 0;
    const notifications = new Map();
    class PreviewTransport extends Service {
      constructor(ctx) {
        super(ctx, 'transport');
      }
      onNotification(method, handler) {
        notifications.set(method, handler);
        return () => notifications.delete(method);
      }
      async request(method, params) {
        previewReads++;
        assert.equal(params.snapshot_id, 'opening:/proj/next');
        if (method === 'host/workspace.listFiles') {
          assert.equal(params.max_depth, 0);
          return {
            rootDir: '/proj/next', filelistCount: 0, externalFiles: [],
            tree: [{ name: 'src', path: '/proj/next/src', isDir: true, hasChildren: true }],
          };
        }
        assert.equal(method, 'host/workspace.listDir');
        assert.equal(params.dir, '/proj/next/src');
        return { dir: params.dir, entries: [{ name: 'next.sv', path: params.dir + '/next.sv', isDir: false }] };
      }
    }

    class CmdSvc extends Service {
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
    class LayoutSvc extends Service {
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
    class DiagSvc extends Service {
      constructor(ctx) {
        super(ctx, 'diagnostics');
      }
      registerProvider() {
        return () => {};
      }
      listProviders() {
        return [];
      }
      async queryDiagnostics() {
        return { total: 0, revision: 1, items: [] };
      }
      async getRootCauseClusters() {
        return [];
      }
    }
    const snap = {
      snapshotId: 'snap-reload',
      targetName: 'default',
      kind: 'lint',
      rootDir: '/proj/lazy',
      paramOverrides: {},
      filelists: [],
      projectFilelists: [],
      targetFilelists: [],
      sourceFiles: [],
      externalFiles: [],
      includeDirs: [],
      defines: [],
      libdbPaths: [],
      constraintPaths: [],
      policyPaths: [],
      waiverPaths: [],
      variables: {},
      missingVariables: [],
      diagnostics: [],
    };
    class WsSvc extends Service {
      constructor(ctx) {
        super(ctx, 'workspace');
      }
      getActiveSnapshot() {
        return snap;
      }
      async openWorkspace() {
        return { snapshot: snap };
      }
      async reload() {
        dirVersion += 1;
        return snap;
      }
      async listFiles() {
        rootReads++;
        return {
          rootDir: '/proj/lazy',
          filelistCount: 0,
          externalFiles: [],
          tree: [
            {
              name: 'rtl',
              path: '/proj/lazy/rtl',
              isDir: true,
              inFilelist: false,
              hasChildren: true,
              children: [],
            },
          ],
        };
      }
      async listDir(dirPath) {
        listDirCalls += 1;
        return {
          dir: dirPath,
          entries: [
            {
              name: `alu_v${dirVersion}.sv`,
              path: `${dirPath}/alu_v${dirVersion}.sv`,
              isDir: false,
              inFilelist: false,
            },
          ],
        };
      }
    }

    await root.use(CmdSvc);
    await root.use(LayoutSvc);
    await root.use(DiagSvc);
    await root.use(WsSvc);

    await root.use(PreviewTransport);
    const fiber = root.use(WorkspacePlugin);
    await fiber;
    await new Promise((r) => setImmediate(r));

    const container = new MiniEl('div');
    const disposePanel = panelFactories.get('workspace-files')(container);

    // Expand `rtl` via revealFile so it enters expandedDirs and loads v1 children.
    await root.command.executeCommand('workspace.revealFile', '/proj/lazy/rtl/alu_v1.sv');
    assert.equal(listDirCalls, 1);
    let vm = await root.command.executeCommand('workspace.getFilesViewModel');
    assert.equal(vm.tree[0].children[0]?.name, 'alu_v1.sv');

    // Trigger workspace.reload (which clears lazy cache) -> expanded `rtl` MUST be reloaded automatically!
    await root.command.executeCommand('workspace.reload');
    assert.equal(listDirCalls, 2, 'expanded directory must be re-fetched on cache invalidation');
    vm = await root.command.executeCommand('workspace.getFilesViewModel');
    assert.equal(
      vm.tree[0].children[0]?.name,
      'alu_v2.sv',
      'expanded directory must show refreshed children instead of appearing empty',
    );

    // IPC can deliver the open response before the preview notification.
    notifications.get('workspace/opening')({ rootDir: snap.rootDir, snapshotId: 'opening:' + snap.rootDir });
    await new Promise((r) => setImmediate(r));
    assert.equal(previewReads, 0, 'a late preview cannot replace the committed file tree');
    const readsBeforeOpen = rootReads;
    dirVersion++;
    await root.command.executeCommand('workspace.open', '/proj/lazy/rtl');
    assert.ok(rootReads > readsBeforeOpen, 'reopening refreshes Files even when the project snapshot is unchanged');
    const findRow = (el, path) => el.title === path ? el : el.children.map(c => findRow(c, path)).find(Boolean);
    assert.ok(findRow(container, '/proj/lazy/rtl/alu_v3.sv'));
    assert.match(findRow(container, '/proj/lazy/rtl').className, /vp-tree-selected/);
    await root.command.executeCommand('workspace.collapseAll');
    const filter = container.children[0].children.find(el => el.className === 'vp-files-filter-bar').children[0];
    filter.value = 'no-match';
    filter.dispatchEvent('input');
    await root.command.executeCommand('workspace.open', '/proj/lazy/rtl');
    assert.equal(filter.value, '', 'a previous filter cannot hide the selected folder');
    assert.equal(findRow(container, '/proj/lazy/rtl/alu_v3.sv')?.style.display, '');

    // Browse a different folder before its snapshot arrives, without changing the active target.
    notifications.get('workspace/opening')({ rootDir: '/proj/next', snapshotId: 'opening:/proj/next' });
    await new Promise((r) => setImmediate(r));
    findRow(container, '/proj/next/src').dispatchEvent('click');
    await new Promise((r) => setImmediate(r));
    assert.ok(findRow(container, '/proj/next/src/next.sv'));
    assert.equal(root.workspace.getActiveSnapshot().rootDir, '/proj/lazy');

    disposePanel?.();
    await fiber.dispose();
    await root.fiber.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});
