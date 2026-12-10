import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import { createSourceSpan1Based } from '@vplatform/contracts';
import WorkspacePlugin, {
  buildFilesTreeViewModel,
  buildProjectPanelViewModel,
} from '../dist/index.js';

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
