import { createSourceSpan1Based } from '@vplatform/contracts';
import type {
  DiscoveredPluginRecord,
  HostTransport,
  PanelSpec,
  TargetSnapshot,
  ToolchainStatusItem,
  WorkspaceFilelistScope,
  WorkspaceOpenResult,
} from '@vplatform/contracts';
import { InMemoryHostTransport, createWorkbenchKernel } from '@vplatform/kernel';
import AiFixerPlugin from '@vplatform/plugin-ai-fixer';
import ChipInsightPlugin from '@vplatform/plugin-chipinsight';
import FimPlugin from '@vplatform/plugin-fim';
import SchematicPlugin from '@vplatform/plugin-schematic';
import SearchPlugin from '@vplatform/plugin-search';
import TerminalPlugin from '@vplatform/plugin-terminal';
import { createXtermAdapter } from '@vplatform/plugin-terminal/xterm';
import VcsPlugin from '@vplatform/plugin-vcs';
import VEditEditorService, { shortcut } from '@vplatform/plugin-vedit';
import WaveformPlugin from '@vplatform/plugin-waveform';
import WorkspacePlugin from '@vplatform/plugin-workspace';
import { installActivity, LOG_PANEL } from './activity.js';
import { ICONS } from './icons.js';
import { installPluginSettings } from './pluginSettings.js';
import { renderProjectSettings } from './projectSettings.js';
import {
  PRODUCT_THEMES,
  applyProductTheme,
  applyUiFontSize,
  loadSavedFontSize,
  loadSavedThemeId,
  loadSavedVncCrisp,
  migrateUiPreferences,
  saveVncCrisp,
  type ResolvedProductTheme,
} from './themes.js';

interface PreloadBridge extends HostTransport {
  vncCrispDefault?: boolean;
  initialWorkspace?: string;
  readonly isConnected?: boolean;
  readonly connectionError?: string;
  openFolderDialog?: () => Promise<string | null>;
  openFileDialog?: () => Promise<string | null>;
  openFilelistsDialog?: (defaultPath?: string) => Promise<string[]>;
}

declare global {
  interface Window {
    vplatformBridge?: PreloadBridge;
    vplatformPluginAssetUrl?: (record: DiscoveredPluginRecord) => string;
  }
}

interface MenuEntry {
  readonly label?: string;
  readonly shortcut?: string;
  readonly checked?: boolean;
  readonly separator?: boolean;
  readonly disabled?: boolean;
  readonly swatch?: string;
  readonly action?: () => void | Promise<void>;
}

const KNOWN_PANELS: ReadonlyArray<PanelSpec> = [
  { id: 'vp-workspace-files', title: 'Files', component: 'workspace-files', location: 'left' },
  { id: 'vp-workspace-project', title: 'Project', component: 'workspace-project', location: 'left' },
  { id: 'vp-chipinsight-hierarchy', title: 'Hierarchy', component: 'chipinsight-hierarchy', location: 'left' },
  { id: 'vp-search-panel', title: 'Search', component: 'search-panel', location: 'left' },
  { id: 'vp-vcs-panel', title: 'Source Control', component: 'vcs-panel', location: 'left' },
  { id: 'vp-vedit-editor', title: 'VEdit', component: 'vedit-editor', location: 'center' },
  { id: 'vp-welcome', title: 'Workbench', component: 'welcome', location: 'center' },
  { id: 'vp-schematic-canvas', title: 'Schematic', component: 'schematic-canvas', location: 'center' },
  { id: 'vp-chipinsight-review', title: 'ChipInsight', component: 'chipinsight-review', location: 'right' },
  { id: 'vp-ai-fixer-panel', title: 'AI Fixer', component: 'ai-fixer-panel', location: 'right' },
  { id: 'vp-vedit-problems', title: 'Problems', component: 'vedit-problems', location: 'bottom' },
  { id: 'vp-chipinsight-findings', title: 'Findings', component: 'chipinsight-findings', location: 'bottom' },
  { id: 'vp-chipinsight-waivers', title: 'Waivers', component: 'chipinsight-waivers', location: 'bottom' },
  LOG_PANEL,
  { id: 'vp-terminal-panel', title: 'Terminal', component: 'terminal-panel', location: 'bottom' },
  { id: 'vp-waveform-panel', title: 'Waveform', component: 'waveform-panel', location: 'bottom' },
];

async function main(): Promise<void> {
  let activeTheme: ResolvedProductTheme = applyProductTheme(loadSavedThemeId(), false);
  let currentFontSize = applyUiFontSize(loadSavedFontSize(), false);

  const rootEl = document.getElementById('vp-workbench-root');
  const menubarEl = document.getElementById('vp-menubar');
  const toolbarEl = document.getElementById('vp-toolbar');
  const ipcEl = document.getElementById('vp-status-ipc');
  const pluginsEl = document.getElementById('vp-status-plugins');
  const projectStatusEl = document.getElementById('vp-status-project');
  const vcsStatusEl = document.getElementById('vp-status-vcs');
  const docStatusEl = document.getElementById('vp-status-doc');
  const toastEl = document.getElementById('vp-status-toast');
  const findingsStatusEl = document.getElementById('vp-status-findings');
  const themeStatusEl = document.getElementById('vp-status-theme');
  const vncBtn = document.getElementById('vp-vnc-toggle');
  const overlayBackdrop = document.getElementById('vp-overlay-backdrop');
  const overlayDialog = document.getElementById('vp-overlay-dialog');
  if (!rootEl) return;

  const bridge: HostTransport = window.vplatformBridge ?? new InMemoryHostTransport();
  const initialCrisp = Boolean(window.vplatformBridge?.vncCrispDefault);

  let activityStorage: Storage | undefined;
  try { activityStorage = window.localStorage; } catch { /* Storage is optional. */ }
  const ctx = await createWorkbenchKernel({
    activityStorage,
    transport: bridge,
    container: rootEl,
    vncCrisp: loadSavedVncCrisp(initialCrisp),
    pluginAssetUrl: window.vplatformPluginAssetUrl,
  });

  ctx.on('i18n/changed', locale => { document.documentElement.lang = locale; });
  installActivity(ctx);
  installPluginSettings(ctx);
  window.addEventListener('error', ev => {
    ctx.activity.failure('Renderer', 'Unhandled error', ev.error ?? ev.message);
  });
  window.addEventListener('unhandledrejection', ev => {
    ctx.activity.failure('Renderer', 'Unhandled promise rejection', ev.reason);
  });
  window.addEventListener('pagehide', () => ctx.activity.flush());

  const mount = async (id: string, start: () => PromiseLike<unknown>) => {
    try { await start(); }
    catch (error) { ctx.activity.failure(id, 'Built-in plugin activation failed', error); }
  };
  // Mount in spatial order so VEdit establishes the center stage, then left/bottom dock cleanly around it.
  const basicEditor = new URLSearchParams(window.location.search).get('editor') === 'basic';
  if (basicEditor) document.title += ' — Basic Editor';
  await mount('VEditEditorService', () => ctx.use(VEditEditorService,
    basicEditor ? { plainTextOnly: true } : { useMonaco: true }));
  await mount('FimPlugin', () => ctx.use(FimPlugin));
  await mount('WorkspacePlugin', () => ctx.use(WorkspacePlugin));
  await mount('ChipInsightPlugin', () => ctx.use(ChipInsightPlugin));
  await mount('SearchPlugin', () => ctx.use(SearchPlugin, { openPanelOnStart: true }));
  await mount('VcsPlugin', () => ctx.use(VcsPlugin, { openPanelOnStart: true }));
  await mount('TerminalPlugin', () => ctx.use(TerminalPlugin, { openPanelOnStart: true, xtermAdapter: createXtermAdapter() }));
  await mount('SchematicPlugin', () => ctx.use(SchematicPlugin));
  await mount('WaveformPlugin', () => ctx.use(WaveformPlugin));
  await mount('AiFixerPlugin', () => ctx.use(AiFixerPlugin));

  ctx.layout.openPanel({ ...LOG_PANEL, params: { inactive: true } });

  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  const showToast = (message: string, durationMs = 4000, kind: 'info' | 'error' = 'info'): void => {
    ctx.activity.record({ source: 'Workbench', level: kind, message });
    if (!toastEl) return;
    toastEl.classList.toggle('vp-status-toast-error', kind === 'error');
    toastEl.textContent = message;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.textContent = '';
      toastEl.classList.remove('vp-status-toast-error');
    }, durationMs);
  };

  let openMenuName: string | null = null;
  const closeMenus = (): void => {
    openMenuName = null;
    document.querySelectorAll('.vp-dropdown-menu:not(.vp-context-menu)').forEach((el) => el.remove());
    document.querySelectorAll('.vp-menu-trigger.vp-active').forEach((el) => el.classList.remove('vp-active'));
  };

  const closeOverlay = (): void => {
    if (overlayBackdrop) overlayBackdrop.hidden = true;
    if (overlayDialog) overlayDialog.innerHTML = '';
  };

  overlayBackdrop?.addEventListener('click', (ev) => {
    if (ev.target === overlayBackdrop) closeOverlay();
  });

  document.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target?.closest('#vp-menubar') && !target?.closest('.vp-theme-picker-wrap')) {
      closeMenus();
    }
  });

  // Prevent default browser context menu on non-editable workbench chrome when no panel menu handled it.
  document.addEventListener('contextmenu', (ev) => {
    if (ev.defaultPrevented) return;
    const target = ev.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
      return;
    }
    ev.preventDefault();
  });

  let workspaceStatusText = 'No workspace opened yet.';
  let cachedToolchains: ToolchainStatusItem[] = [];
  let renderWelcomeState: (() => void) | undefined;
  let targetSelectEl: HTMLSelectElement | undefined;
  let switchingTarget = false;

  const refreshPluginStatus = (): void => {
    if (pluginsEl) {
      const statuses = ctx.pluginLoader.listStatuses();
      const activeCount = statuses.filter((s) => s.state === 'active').length;
      const degradedCount = statuses.filter((s) => s.state === 'degraded').length;
      pluginsEl.textContent = basicEditor ? 'Basic Editor · External plugins off' :
        `Plugins: ${statuses.length} discovered, ${activeCount} active, ${degradedCount} degraded`;
    }
    renderWelcomeState?.();
  };

  const activateWorkspacePlugins = async (rootDir: string): Promise<void> => {
    try {
      await ctx.pluginLoader.activateForWorkspace(rootDir);
      refreshPluginStatus();
    } catch (err) {
      showToast(`Workspace plugin activation failed: ${err instanceof Error ? err.message : String(err)}`, 6000, 'error');
    }
  };

  const activateLanguagePlugins = async (languageId: string): Promise<void> => {
    await ctx.pluginLoader.activateForEvent(`onLanguage:${languageId}`);
    refreshPluginStatus();
  };

  const focusOrOpenPanel = (panelId: string): void => {
    const spec = KNOWN_PANELS.find((p) => p.id === panelId);
    if (!spec) return;
    ctx.layout.openPanel(spec);
  };

  const togglePanel = (panelId: string): void => {
    const isOpen = ctx.layout.listPanels().some((p) => p.id === panelId);
    if (isOpen) {
      ctx.layout.closePanel(panelId);
    } else {
      focusOrOpenPanel(panelId);
    }
  };

  const updateStatusBar = (): void => {
    if (vncBtn) {
      vncBtn.textContent = `VNC Crisp: ${ctx.layout.isVncCrispMode() ? 'ON' : 'OFF'}`;
    }
    if (themeStatusEl) {
      themeStatusEl.textContent = `Theme: ${activeTheme.name}`;
    }
    const snap = ctx.workspace.getActiveSnapshot();
    if (projectStatusEl) {
      if (snap) {
        const dirName = snap.rootDir.split('/').filter(Boolean).pop() ?? snap.rootDir;
        projectStatusEl.textContent = `Project: ${dirName} [${snap.targetName}]`;
        projectStatusEl.title = `${snap.rootDir} (${snap.sourceFiles.length} source files)`;
      } else {
        projectStatusEl.textContent = 'Project: (none)';
      }
    }
    if (docStatusEl) {
      const openDocs = ctx.get('editor')?.getOpenDocuments() ?? [];
      const dirtyCount = openDocs.filter((d) => d.isDirty).length;
      const firstDoc = openDocs[0];
      if (firstDoc) {
        const name = firstDoc.path.split('/').pop() ?? firstDoc.path;
        docStatusEl.textContent = `${openDocs.length} tab(s) · ${name}${dirtyCount > 0 ? ` · ● ${dirtyCount} unsaved` : ''}`;
      } else {
        docStatusEl.textContent = '';
      }
    }
    if (targetSelectEl) {
      const targets = ctx.workspace.getTargets();
      targetSelectEl.innerHTML = '';
      if (targets.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = snap ? `Target: ${snap.targetName}` : 'No target';
        targetSelectEl.append(opt);
        targetSelectEl.disabled = true;
      } else {
        targetSelectEl.disabled = switchingTarget;
        for (const t of targets) {
          const opt = document.createElement('option');
          opt.value = t.name;
          opt.textContent = `${t.name} [${t.kind}]`;
          opt.selected = t.name === snap?.targetName;
          targetSelectEl.append(opt);
        }
      }
    }
  };

  let findingKeys = new Set<string>();
  let findingRequest = 0;
  const refreshFindingsCounter = async (): Promise<void> => {
    const request = ++findingRequest;
    if (!findingsStatusEl) return;
    try {
      const page = await ctx.diagnostics.queryDiagnostics({ offset: 0, limit: 500 });
      if (request !== findingRequest) return;
      const next = new Set<string>();
      for (const item of page.items) {
        if (item.waived_by || (item.severity !== 'Error' && item.severity !== 'Warning')) continue;
        const key = JSON.stringify([item.providerId, item.id, item.severity, item.span, item.message]);
        next.add(key);
        if (!findingKeys.has(key)) ctx.activity.record({
          source: item.providerId, level: item.severity === 'Error' ? 'error' : 'warn',
          message: item.rule_id + ' · ' + item.message, span: item.span,
        });
      }
      findingKeys = next;
      if (page.total > page.items.length) ctx.activity.record({
        source: 'Findings', level: 'info',
        message: `Showing the first ${page.items.length} of ${page.total} diagnostics. Open Findings for the full list.`,
      });
      const errCount = page.items.filter((i) => !i.waived_by && i.severity === 'Error').length;
      const warnCount = page.items.filter((i) => !i.waived_by && i.severity === 'Warning').length;
      findingsStatusEl.textContent = `● ${errCount}  ▲ ${warnCount}`;
      findingsStatusEl.classList.toggle('vp-status-has-err', errCount > 0);
      findingsStatusEl.classList.toggle('vp-status-has-warn', errCount === 0 && warnCount > 0);
    } catch {
      if (request === findingRequest) findingsStatusEl.textContent = 'Findings unavailable';
    }
  };

  const openPathPromptModal = (title: string, placeholder: string, onSubmit: (val: string) => void, initial?: string): void => {
    if (!overlayBackdrop || !overlayDialog) return;
    overlayDialog.innerHTML = '';
    const hdr = document.createElement('div');
    hdr.className = 'vp-modal-header';
    hdr.textContent = title;
    const form = document.createElement('form');
    form.className = 'vp-modal-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'vp-modal-input';
    input.placeholder = placeholder;
    input.value = initial ?? ctx.workspace.getActiveSnapshot()?.rootDir ?? '';
    const btns = document.createElement('div');
    btns.className = 'vp-modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'vp-btn';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', closeOverlay);
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.className = 'vp-btn vp-btn-primary';
    ok.textContent = 'Open';
    btns.append(cancel, ok);
    form.append(input, btns);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const val = input.value.trim();
      closeOverlay();
      if (val) onSubmit(val);
    });
    overlayDialog.append(hdr, form);
    overlayBackdrop.hidden = false;
    input.focus();
    input.select();
  };

  function toggleVncCrisp(): void {
    const enabled = !ctx.layout.isVncCrispMode();
    ctx.layout.setVncCrispMode(enabled);
    saveVncCrisp(enabled);
    updateStatusBar();
  }

  function projectSettings(focus?: unknown): void {
    ctx.settings.open('workspace.project', focus === 'topModule' ? focus : undefined);
  }

  ctx.settings.registerPage({
    id: 'workspace.project',
    title: 'Project & Libraries',
    mount(host, page) {
      const snapshot = ctx.workspace.getActiveSnapshot();
      if (!snapshot) throw new Error('Open a workspace folder before saving a project.');
      let edited = false;
      page.canLeave = () => !host.inert && (!edited || window.confirm('Discard unsaved project settings?'));
      renderProjectSettings(host, {
        onEdit: () => { edited = true; },
        snapshot,
        pickFilelists: window.vplatformBridge?.openFilelistsDialog,
        pickDirectory: window.vplatformBridge?.openFolderDialog,
        cancel: page.close,
        onError: error => ctx.activity.failure('Project Settings', 'Could not update project', error),
        save: async (settings) => {
          if (!ctx.workspace.saveProject) throw new Error('Project settings require a newer workspace service.');
          host.inert = true;
          const result = await ctx.workspace.saveProject(settings).finally(() => { host.inert = false; });
          page.close();
          updateStatusBar();
          focusOrOpenPanel(page.focus === 'topModule' ? 'vp-chipinsight-hierarchy' : 'vp-workspace-project');
          const warnings = result.snapshot.diagnostics.length;
          showToast(`Saved vplatform.toml · ${result.snapshot.targetName}` +
            (warnings ? ` · ${warnings} issue(s) in Project` : ''), 5000, warnings ? 'error' : 'info');
        },
      });
      if (page.focus === 'topModule') host.querySelector<HTMLInputElement>('[name=topModule]')?.select();
      host.onkeydown = event => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          host.querySelector('form')?.requestSubmit();
        }
      };
    },
  });

  let openingPath: string | undefined;
  async function openWorkspacePath(targetPath: string): Promise<void> {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    try {
      openingPath = trimmed;
      workspaceStatusText = `Opening ${trimmed}...`;
      renderWelcomeState?.();
      focusOrOpenPanel('vp-workspace-files');
      const opened = await ctx.command.executeCommand<WorkspaceOpenResult>('workspace.open', trimmed);
      const snap = opened.snapshot;
      workspaceStatusText = `Workspace ready: ${snap.rootDir} | target=${snap.targetName} | files=${snap.sourceFiles.length} | top=${snap.topModule ?? '(auto)'}`;
      if (opened.configWarnings.length) {
        showToast(`Configuration warning: ${opened.configWarnings[0]!.code}. Check vplatform.toml.`, 7000, 'error');
      } else {
        showToast(`Opened workspace ${snap.rootDir} (${snap.sourceFiles.length} files)`);
      }

      // Leave any file opened during project loading in focus.
      const editor = ctx.get('editor');
      if (editor && editor.getOpenDocuments().length === 0 && snap.sourceFiles.length > 0) {
        const preferred =
          (snap.topModule
            ? snap.sourceFiles.find((f) => {
                const base = (f.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
                return base.toLowerCase() === snap.topModule?.toLowerCase();
              })
            : undefined) ?? snap.sourceFiles[0];
        if (preferred) {
          await editor.openFile(preferred, { focus: true }).catch(error =>
            ctx.activity.failure('VEdit', 'Cannot open ' + preferred, error));
        }
      }
      updateStatusBar();
      void refreshFindingsCounter();
    } catch (err) {
      workspaceStatusText = `Open failed: ${err instanceof Error ? err.message : String(err)}`;
      showToast(workspaceStatusText, 6000, 'error');
    } finally {
      if (openingPath === trimmed) openingPath = undefined;
    }
    renderWelcomeState?.();
  }

  const checkoutSvn = () => openPathPromptModal('SVN Checkout', 'Repository URL', url => {
    const checkout = async (root: string) => {
      try {
        const params = { root, op: 'svn_checkout', target: url };
        const result = await ctx.transport.request<typeof params, { requires_confirmation: boolean; prompt: string }>('host/vcs.write', params);
        if (!result.requires_confirmation || !window.confirm([result.prompt, url, root].join('\n'))) return;
        const response = await ctx.transport.request<Record<string, unknown>, {outcome: { success: boolean; stderr: string }}>(
          'host/vcs.write', { ...params, confirmed: true });
        if (!response.outcome.success) throw new Error(response.outcome.stderr);
        await openWorkspacePath(root);
      } catch (error) { showToast(String(error), 8000, 'error'); }
    };
    const pick = window.vplatformBridge?.openFolderDialog;
    if (pick) void pick().then(dir => { if (dir) void checkout(dir); });
    else openPathPromptModal('Checkout into an empty directory', 'Destination', dir => void checkout(dir), '');
  }, '');

  const promptOpenFolder = async (): Promise<void> => {
    if (window.vplatformBridge?.openFolderDialog) {
      const selected = await window.vplatformBridge.openFolderDialog();
      if (selected) await openWorkspacePath(selected);
      return;
    }
    openPathPromptModal('Open RTL Workspace Folder', '/path/to/rtl-workspace', (p) => {
      void openWorkspacePath(p);
    });
  };

  const openMultiFilelistPromptModal = (
    defaultScope: WorkspaceFilelistScope,
  ): Promise<string[]> =>
    new Promise((resolve) => {
      if (!overlayBackdrop || !overlayDialog) {
        resolve([]);
        return;
      }
      let settled = false;
      const finish = (paths: string[]) => {
        if (settled) return;
        settled = true;
        closeOverlay();
        resolve(paths);
      };
      overlayDialog.innerHTML = '';
      const hdr = document.createElement('div');
      hdr.className = 'vp-modal-header';
      hdr.textContent = `Import Project Filelist(s) — Scope: ${defaultScope === 'target' ? (ctx.workspace.getActiveSnapshot()?.targetName ?? 'target') : 'Project'}`;
      const form = document.createElement('form');
      form.className = 'vp-modal-form';
      const hint = document.createElement('div');
      hint.className = 'vp-help-tip';
      hint.textContent = 'Enter one or more .f / .F filelist paths (one per line, relative to workspace or absolute):';
      const area = document.createElement('textarea');
      area.className = 'vp-modal-input';
      area.rows = 5;
      area.placeholder = 'rtl/core.f\nsim/tb.f';
      const btns = document.createElement('div');
      btns.className = 'vp-modal-actions';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'vp-btn';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', () => finish([]));
      const ok = document.createElement('button');
      ok.type = 'submit';
      ok.className = 'vp-btn vp-btn-primary';
      ok.textContent = 'Import Filelist(s)';
      btns.append(cancel, ok);
      form.append(hint, area, btns);
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const paths = area.value
          .split(/[\r\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        finish(paths);
      });
      overlayDialog.append(hdr, form);
      overlayBackdrop.hidden = false;
      area.focus();
    });

  const pickFilelistPaths = async (options?: {
    defaultPath?: string;
    scope?: WorkspaceFilelistScope;
  }): Promise<string[]> => {
    const startDir = options?.defaultPath ?? ctx.workspace.getActiveSnapshot()?.rootDir;
    if (window.vplatformBridge?.openFilelistsDialog) {
      const selected = await window.vplatformBridge.openFilelistsDialog(startDir);
      return Array.isArray(selected) ? selected : [];
    }
    return openMultiFilelistPromptModal(options?.scope ?? 'project');
  };

  const promptImportFilelists = async (scope: WorkspaceFilelistScope = 'project'): Promise<void> => {
    const picked = await pickFilelistPaths({ scope });
    if (picked.length === 0) return;
    try {
      // If no workspace is open yet, open the first filelist's parent directory automatically.
      if (!ctx.workspace.getActiveSnapshot()) {
        const first = picked[0]!;
        const slash = first.lastIndexOf('/');
        const parentDir = slash > 0 ? first.slice(0, slash) : first;
        await openWorkspacePath(parentDir);
      }
      const res = await ctx.command.executeCommand<{
        snapshot?: TargetSnapshot;
        added?: string[];
        persisted?: boolean;
        note?: string;
      }>('workspace.importFilelists', picked, { scope, persist: true });
      focusOrOpenPanel('vp-workspace-project');
      updateStatusBar();
      void refreshFindingsCounter();
      const totalFl = res?.snapshot?.filelists.length ?? picked.length;
      const totalSrc = res?.snapshot?.sourceFiles.length ?? 0;
      const addedCount = res?.added?.length ?? picked.length;
      const suffix = res?.note ? ` (${res.note})` : '';
      showToast(
        addedCount > 0
          ? `Imported ${addedCount} filelist(s) — ${totalFl} active, ${totalSrc} source files${suffix}`
          : `Filelist(s) already imported (${totalFl} active)${suffix}`,
        5000,
      );
    } catch (err) {
      showToast(
        `Import filelist failed: ${err instanceof Error ? err.message : String(err)}`,
        6000,
        'error',
      );
    }
  };

  // Editing a file must work without any workspace, including a broken project file.
  async function openTextFile(filePath: string): Promise<boolean> {
    try {
      await ctx.editor.openFile(filePath, { focus: true });
      updateStatusBar();
      showToast(`Opened ${filePath.split('/').pop() ?? filePath}`);
      return true;
    } catch (err) {
      showToast(`Failed to open file: ${err instanceof Error ? err.message : String(err)}`, 6000, 'error');
      return false;
    }
  }

  const promptOpenFile = async (asProject = false): Promise<void> => {
    const open = async (path: string) => {
      if (asProject && path.split('/').pop() !== 'vplatform.toml') {
        showToast('Select the project root’s vplatform.toml file.', 5000, 'error');
        return;
      }
      if (await openTextFile(path) && asProject) await openWorkspacePath(path);
    };
    if (window.vplatformBridge?.openFileDialog) {
      const selected = await window.vplatformBridge.openFileDialog();
      if (selected) await open(selected);
      return;
    }
    openPathPromptModal(asProject ? 'Open Project File' : 'Open File',
      asProject ? '/path/to/vplatform.toml' : '/path/to/module.sv', path => { void open(path); });
  };
  const openQuickPicker = (mode: 'files' | 'commands'): void => {
    if (!overlayBackdrop || !overlayDialog) return;
    overlayDialog.innerHTML = '';
    const hdr = document.createElement('div');
    hdr.className = 'vp-modal-header';
    hdr.textContent = mode === 'files' ? 'Quick Open File (Ctrl+P)' : 'Command Palette (Ctrl+Shift+P)';

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'vp-modal-input';
    input.placeholder =
      mode === 'files' ? 'Type a filename or path...' : 'Type a command title or ID...';

    const list = document.createElement('ul');
    list.className = 'vp-picker-list';

    interface PickerItem {
      readonly title: string;
      readonly subtitle: string;
      readonly shortcut?: string;
      readonly run: () => void | Promise<void>;
    }

    const snap = ctx.workspace.getActiveSnapshot();
    const commandItems = (): PickerItem[] => {
      const commands = new Map(ctx.command.listCommands().map((cmd) => [cmd.id, cmd]));
      const ids = new Set([...commands.keys(), ...ctx.pluginLoader.listActivationCommands()]);
      return Array.from(ids, (id) => {
        const command = commands.get(id);
        return {
          title: command?.title ?? id,
          subtitle: command?.title === id || !command ? '' : id,
          shortcut: command?.keybinding,
          run: async () => {
            try {
              await ctx.command.executeCommand(id);
              showToast(`Executed: ${command?.title ?? id}`);
            } finally {
              refreshPluginStatus();
            }
          },
        };
      });
    };
    const allItems: PickerItem[] =
      mode === 'files'
        ? (snap?.sourceFiles ?? []).map((fullPath) => {
            const rel =
              snap && fullPath.startsWith(`${snap.rootDir}/`)
                ? fullPath.slice(snap.rootDir.length + 1)
                : fullPath;
            return {
              title: fullPath.split('/').pop() ?? fullPath,
              subtitle: rel,
              run: async () => {
                await ctx.get('editor')?.openFile(fullPath, { focus: true });
                focusOrOpenPanel('vp-vedit-editor');
                updateStatusBar();
              },
            };
          })
        : commandItems();

    const runItem = async (item: PickerItem): Promise<void> => {
      closeOverlay();
      try {
        await item.run();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 6000, 'error');
      }
    };
    let filtered: PickerItem[] = [];
    let selectedIdx = 0;

    const renderList = () => {
      const q = input.value.trim().toLowerCase();
      filtered = (q
        ? allItems.filter((it) => it.title.toLowerCase().includes(q) || it.subtitle.toLowerCase().includes(q))
        : allItems).slice(0, 40);
      selectedIdx = Math.max(0, Math.min(selectedIdx, Math.max(0, filtered.length - 1)));
      list.innerHTML = '';
      if (filtered.length === 0) {
        const li = document.createElement('li');
        li.className = 'vp-picker-empty';
        li.textContent =
          mode === 'files' && !snap
            ? 'Open a workspace folder first to quick-open files.'
            : 'No matching items.';
        list.append(li);
        return;
      }
      for (const [i, it] of filtered.entries()) {
        const li = document.createElement('li');
        li.className = i === selectedIdx ? 'vp-picker-item vp-picker-selected' : 'vp-picker-item';
        const mainSpan = document.createElement('span');
        mainSpan.className = 'vp-picker-title';
        mainSpan.textContent = it.title;
        li.append(mainSpan);
        if (it.subtitle) {
          const subSpan = document.createElement('span');
          subSpan.className = 'vp-picker-sub';
          subSpan.textContent = it.subtitle;
          li.append(subSpan);
        }
        if (it.shortcut) {
          const kbd = document.createElement('kbd');
          kbd.className = 'vp-kbd';
          kbd.textContent = it.shortcut;
          li.append(kbd);
        }
        li.addEventListener('click', () => void runItem(it));
        list.append(li);
      }
    };

    input.addEventListener('input', () => {
      selectedIdx = 0;
      renderList();
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeOverlay();
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        selectedIdx = Math.min(Math.max(0, filtered.length - 1), selectedIdx + 1);
        renderList();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        selectedIdx = Math.max(0, selectedIdx - 1);
        renderList();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        const chosen = filtered[selectedIdx];
        if (chosen) void runItem(chosen);
      }
    });

    renderList();
    overlayDialog.append(hdr, input, list);
    overlayBackdrop.hidden = false;
    input.focus();
  };

  const openHelpModal = (): void => {
    if (!overlayBackdrop || !overlayDialog) return;
    overlayDialog.innerHTML = '';
    const hdr = document.createElement('div');
    hdr.className = 'vp-modal-header';
    hdr.textContent = 'VPlatform Quick Guide & Shortcuts (F1)';

    const body = document.createElement('div');
    body.className = 'vp-help-body';
    const shortcuts: Array<[string, string]> = [
      ['Ctrl + Shift + O', 'Open RTL Workspace Folder'],
      ['Ctrl + Shift + I', 'Import One or Multiple Project Filelists (.f / .F)'],
      ['Ctrl + O', 'Open Source File or Auto-Import Filelist (.f)'],
      ['Ctrl + P', 'Quick Open Workspace File'],
      ['Ctrl + Shift + P', 'Command Palette (all plugin commands)'],
      ['Ctrl + S', 'Save Active Document (atomic zero-port write)'],
      ['Ctrl + F', 'Find in Current File'],
      ['Tab', 'Accept the selected suggestion while typing'],
      ['Ctrl + Space', 'Reopen suggestions'],
      ['Ctrl + Shift + F', 'Search & Replace Across Workspace'],
      ['Ctrl + Alt + C', 'Toggle / Focus Source Control (SVN / Git)'],
      ['F12 / Shift + F12', 'Go to Definition / Find References'],
      ['F8 / Shift + F8', 'Next / Previous Diagnostic in File'],
      ['Shift + Alt + F', 'Format Document (active LSP provider)'],
      ['Ctrl+F / Ctrl+H', 'Find and replace in the current file (F3 / Shift+F3)'],
      ['Shift+Alt+Drag', 'Rectangular column selection'],
      ['Alt+Click', 'Add a cursor'],
      ['Shift+Alt+I / End', 'Cursors at line ends / select last character per line'],
      ['Alt+Shift+D / L', 'Trace signal drivers / loads'],
      ['Alt+← / →', 'Go back / forward'],
      ['Ctrl+Shift+M', 'Problems for current module, file or workspace'],
      ['Right-Click', 'Context Menus in Editor, Tabs, Files, Project, VCS, Findings, Terminal, Schematic'],
      ['F1', 'Show this Quick Guide'],
    ];
    const table = document.createElement('table');
    table.className = 'vp-help-table';
    for (const [key, desc] of shortcuts) {
      const tr = document.createElement('tr');
      const td1 = document.createElement('td');
      const kbd = document.createElement('kbd');
      kbd.className = 'vp-kbd';
      kbd.textContent = key;
      td1.append(kbd);
      const td2 = document.createElement('td');
      td2.textContent = desc;
      tr.append(td1, td2);
      table.append(tr);
    }

    const tip = document.createElement('p');
    tip.className = 'vp-help-tip';
    tip.textContent =
      'Layout tip: Drag any card tab to split horizontally/vertically, or pop out a card onto a second monitor. Use the top-right color swatch button to switch between all 6 VEdit themes.';

    const footer = document.createElement('div');
    footer.className = 'vp-modal-actions';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'vp-btn vp-btn-primary';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', closeOverlay);
    footer.append(closeBtn);

    body.append(table, tip, footer);
    overlayDialog.append(hdr, body);
    overlayBackdrop.hidden = false;
    closeBtn.focus();
  };

  const setTheme = (id: string): void => {
    activeTheme = applyProductTheme(id);
    updateStatusBar();
    showToast(`Theme switched to ${activeTheme.name} (${activeTheme.zhName})`);
  };

  const adjustFontSize = (delta: number): void => {
    currentFontSize = applyUiFontSize(delta === 0 ? 13 : currentFontSize + delta);
    showToast(`UI font size: ${currentFontSize}px`);
  };

  const resetDefaultLayout = (): void => {
    for (const zone of ['left', 'bottom', 'right'] as const) ctx.layout.setZoneVisible(zone, true);
    focusOrOpenPanel('vp-vedit-editor');
    focusOrOpenPanel('vp-workspace-files');
    focusOrOpenPanel('vp-workspace-project');
    focusOrOpenPanel('vp-chipinsight-hierarchy');
    focusOrOpenPanel('vp-chipinsight-findings');
    focusOrOpenPanel('vp-terminal-panel');
    focusOrOpenPanel('vp-workspace-files');
    focusOrOpenPanel('vp-chipinsight-findings');
    focusOrOpenPanel('vp-vedit-editor');
    showToast('Default workbench layout restored');
  };

  // Register neutral workbench shell commands so zero-privilege plugins can invoke dialogs cleanly.
  ctx.command.registerCommand({
    id: 'workbench.openTextFile',
    title: 'Workbench: Open File',
    category: 'Workbench',
    handler: (path?: unknown) => typeof path === 'string' ? openTextFile(path) : promptOpenFile(),
  });
  ctx.command.registerCommand({
    id: 'workbench.openFolder',
    title: 'Workbench: Open Workspace Folder',
    category: 'Workbench',
    keybinding: 'Ctrl+Shift+O',
    handler: () => promptOpenFolder(),
  });
  ctx.command.registerCommand({
    id: 'workbench.projectSettings',
    title: 'Project Settings & Libraries',
    category: 'Workbench',
    handler: projectSettings,
  });
  ctx.command.registerCommand({
    id: 'workbench.pickFilelists',
    title: 'Workbench: Pick One or More Filelists',
    category: 'Workbench',
    handler: (opts?: unknown) =>
      pickFilelistPaths(
        opts && typeof opts === 'object'
          ? (opts as { defaultPath?: string; scope?: WorkspaceFilelistScope })
          : undefined,
      ),
  });
  ctx.command.registerCommand({
    id: 'workbench.importFilelists',
    title: 'Workbench: Import Project Filelist(s)',
    category: 'Workbench',
    keybinding: 'Ctrl+Shift+I',
    handler: (scope?: unknown) => promptImportFilelists(scope === 'target' ? 'target' : 'project'),
  });
  ctx.command.registerCommand({
    id: 'workbench.resetLayout',
    title: 'Workbench: Reset Default Layout',
    category: 'Workbench',
    handler: () => resetDefaultLayout(),
  });

  // ---------------- Dropdown Menu Renderer ----------------
  const showDropdownMenu = (anchor: HTMLElement, entries: ReadonlyArray<MenuEntry>): void => {
    const menu = document.createElement('div');
    menu.className = 'vp-dropdown-menu';
    for (const entry of entries) {
      if (entry.separator) {
        const sep = document.createElement('div');
        sep.className = 'vp-menu-sep';
        menu.append(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vp-menu-item';
      btn.disabled = Boolean(entry.disabled);

      const left = document.createElement('span');
      left.className = 'vp-menu-item-left';
      if (entry.swatch) {
        const sw = document.createElement('span');
        sw.className = 'vp-theme-swatch';
        sw.style.background = entry.swatch;
        left.append(sw);
      } else {
        const check = document.createElement('span');
        check.className = 'vp-menu-check';
        check.textContent = entry.checked ? '✓' : '';
        left.append(check);
      }
      const lbl = document.createElement('span');
      lbl.textContent = entry.label ?? '';
      left.append(lbl);
      btn.append(left);

      if (entry.shortcut) {
        const sc = document.createElement('span');
        sc.className = 'vp-menu-shortcut';
        sc.textContent = entry.shortcut;
        btn.append(sc);
      }

      btn.addEventListener('click', async () => {
        closeMenus();
        try { await entry.action?.(); }
        catch (err) {
          showToast(entry.label + ' failed · ' + (err instanceof Error ? err.message : String(err)), 6000, 'error');
        }
      });
      menu.append(btn);
    }

    const rect = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - 240))}px`;
    menu.style.top = `${rect.bottom + 2}px`;
    document.body.append(menu);
  };

  const getMenuItems = (menuName: string): MenuEntry[] => {
    const openPanelIds = new Set(ctx.layout.listPanels().map((p) => p.id));
    if (menuName === 'File') {
      return [
        { label: 'Open Project File…', action: () => promptOpenFile(true) },
        { label: 'SVN Checkout…', action: checkoutSvn },
        { label: 'Open Folder…', shortcut: 'Ctrl+Shift+O', action: () => promptOpenFolder() },
        { label: 'Open File…', shortcut: 'Ctrl+O', action: () => promptOpenFile() },
        { label: 'Import Filelist(s)…', shortcut: 'Ctrl+Shift+I', action: () => promptImportFilelists('project') },
        { label: 'Quick Open File…', shortcut: 'Ctrl+P', action: () => openQuickPicker('files') },
        { label: 'Current File: Compare With SVN BASE', action: async () => { await ctx.command.executeCommand('vcs.activeBase'); } },
        { label: 'Current File: SVN History', action: async () => {
          focusOrOpenPanel('vp-vcs-panel');
          await ctx.command.executeCommand('vcs.activeHistory');
        } },
        { separator: true },
        {
          label: 'Save',
          shortcut: 'Ctrl+S',
          action: async () => {
            const res = await ctx.command.executeCommand('editor.save');
            updateStatusBar();
            showToast(res ? 'Saved active document' : 'No active document to save');
          },
        },
        {
          label: 'Save All',
          action: async () => {
            const saved = (await ctx.command.executeCommand('editor.saveAll')) as unknown[];
            updateStatusBar();
            showToast(`Saved ${Array.isArray(saved) ? saved.length : 0} modified file(s)`);
          },
        },
        {
          label: 'Close Active Tab',
          action: async () => {
            await ctx.command.executeCommand('editor.close');
            updateStatusBar();
          },
        },
        { separator: true },
        {
          label: 'Reload Workspace',
          action: async () => {
            await ctx.command.executeCommand('workspace.reload');
            showToast('Workspace reloaded');
          },
        },
      ];
    }

    if (menuName === 'Edit') {
      const edit = (label: string, shortcut: string, id: string): MenuEntry => ({
        label, shortcut, action: () => {
          focusOrOpenPanel('vp-vedit-editor');
          void ctx.command.executeCommand('editor.edit', id);
        },
      });
      return [
        { label: 'Plugin Settings…', shortcut: 'Ctrl+,', action: () => ctx.settings.open() },
        { separator: true },
        edit('Undo', 'Ctrl+Z', 'undo'), edit('Redo', 'Ctrl+Y', 'redo'),
        edit('Cut', 'Ctrl+X', 'cut'), edit('Copy', 'Ctrl+C', 'copy'), edit('Paste', 'Ctrl+V', 'paste'),
        edit('Select All', 'Ctrl+A', 'selectAll'),
        { separator: true },
        edit('Find in File…', shortcut('Ctrl+f'), 'find'), edit('Replace…', shortcut('Ctrl+h'), 'replace'),
        edit('Go to Line…', 'Ctrl+G', 'editor.action.gotoLine'),
        edit('Trigger Suggest', 'Ctrl+Space', 'editor.action.triggerSuggest'),
        edit('Select Next Match', 'Ctrl+D', 'editor.action.addSelectionToNextFindMatch'),
        edit('Select All Matches', 'Ctrl+Shift+L', 'editor.action.selectHighlights'),
        { label: 'Problems', shortcut: 'Ctrl+Shift+M', action: () => focusOrOpenPanel('vp-vedit-problems') },
        { label: 'Trace Drivers', shortcut: shortcut('Alt+Shift+d'), action: () => void ctx.command.executeCommand('editor.drivers') },
        { label: 'Trace Loads', shortcut: shortcut('Alt+Shift+l'), action: () => void ctx.command.executeCommand('editor.loads') },
        { label: 'Show Driver Tree', action: () => void ctx.command.executeCommand('editor.driverTree') },
        { label: 'Show Load Tree', action: () => void ctx.command.executeCommand('editor.loadTree') },
        { separator: true },
        edit('Cursors at Line Ends', shortcut('Alt+Shift+i'), 'lineEnds'),
        edit('Select Last Character of Each Line', shortcut('Alt+Shift+end'), 'lastColumn'),
        edit('Add Cursor Above', 'Ctrl+Alt+↑', 'editor.action.insertCursorAbove'),
        edit('Add Cursor Below', 'Ctrl+Alt+↓', 'editor.action.insertCursorBelow'),
        edit('Move Line Up', 'Alt+↑', 'editor.action.moveLinesUpAction'),
        edit('Move Line Down', 'Alt+↓', 'editor.action.moveLinesDownAction'),
        edit('Copy Line Up', 'Shift+Alt+↑', 'editor.action.copyLinesUpAction'),
        edit('Copy Line Down', 'Shift+Alt+↓', 'editor.action.copyLinesDownAction'),
        edit('Delete Line', 'Ctrl+Shift+K', 'editor.action.deleteLines'),
        edit('Indent', 'Tab', 'editor.action.indentLines'),
        edit('Outdent', 'Shift+Tab', 'editor.action.outdentLines'),
        edit('Toggle Line Comment', 'Ctrl+/', 'editor.action.commentLine'),
        edit('Toggle Block Comment', 'Shift+Alt+A', 'editor.action.blockComment'),
        { separator: true },
        {
          label: 'Search in Workspace…',
          shortcut: 'Ctrl+Shift+F',
          action: () => focusOrOpenPanel('vp-search-panel'),
        },
        {
          label: 'Command Palette…',
          shortcut: 'Ctrl+Shift+P',
          action: () => openQuickPicker('commands'),
        },
        { separator: true },
        {
          label: 'Go to Definition',
          shortcut: shortcut('f12'),
          action: () => void ctx.command.executeCommand('editor.gotoDefinition'),
        },
        {
          label: 'Format Document',
          shortcut: shortcut('Alt+Shift+f'),
          action: async () => {
            const edits = await ctx.command.executeCommand<unknown[]>('editor.format');
            showToast(edits?.length ? 'Document formatted' : 'No formatting changes available');
          },
        },
        {
          label: 'Jump to Upstream Generated Source',
          action: () => void ctx.command.executeCommand('editor.jumpToUpstreamSource'),
        },
      ];
    }

    if (menuName === 'View') {
      return [
        ...[
          ['Split Right', 'Ctrl+Alt+H', 'splitRight'], ['Split Down', 'Ctrl+Shift+V', 'splitDown'],
          ['Next Editor Group', 'F6', 'nextGroup'], ['Single Editor Group', '', 'singleGroup'],
        ].map(([label, shortcut, command]) => ({ label: label!, shortcut, action: () => {
          focusOrOpenPanel('vp-vedit-editor');
          void ctx.command.executeCommand('editor.' + command);
        } })),
        { label: 'Notifications', action: () => { document.getElementById('vp-bell')?.click(); } },
        ...KNOWN_PANELS.map((p) => ({
          label: `${p.title} (${p.location ?? 'center'})`,
          shortcut: p.id === LOG_PANEL.id ? 'Ctrl+Shift+U' : undefined,
          checked: openPanelIds.has(p.id),
          action: () => p.id === LOG_PANEL.id ? focusOrOpenPanel(p.id) : togglePanel(p.id),
        })),
        { separator: true },
        ...PRODUCT_THEMES.map((t) => ({
          label: `${t.name} (${t.zhName})`,
          swatch: t.accent,
          checked: activeTheme.id === t.id,
          action: () => setTheme(t.id),
        })),
        { separator: true },
        { label: `Increase Font Size (${currentFontSize}px)`, action: () => adjustFontSize(1) },
        { label: `Decrease Font Size (${currentFontSize}px)`, action: () => adjustFontSize(-1) },
        { label: 'Reset Font Size (13px)', action: () => adjustFontSize(0) },
        {
          label: 'VNC Crisp Mode',
          checked: ctx.layout.isVncCrispMode(),
          action: toggleVncCrisp,
        },
        { separator: true },
        { label: 'Reset Default Layout', action: () => resetDefaultLayout() },
      ];
    }

    if (menuName === 'Project') {
      const extCommands = ctx.command
        .listCommands()
        .filter(
          (c) =>
            !c.id.startsWith('workbench.') &&
            !c.id.startsWith('workspace.') &&
            !c.id.startsWith('editor.') &&
            !c.id.startsWith('chipinsight.') &&
            !c.id.startsWith('search.') &&
            !c.id.startsWith('vcs.') &&
            !c.id.startsWith('terminal.') &&
            !c.id.startsWith('schematic.') &&
            !c.id.startsWith('waveform.') &&
            !c.id.startsWith('fim.') &&
            !c.id.startsWith('ai.'),
        );
      return [
        { label: 'Import Filelist(s)…', shortcut: 'Ctrl+Shift+I', action: () => promptImportFilelists('project') },
        { label: 'Open Project File…', action: () => promptOpenFile(true) },
        { label: 'Edit vplatform.toml…', action: async () => {
          const path = openingPath ?? ctx.workspace.getActiveSnapshot()?.rootDir;
          if (!path) return promptOpenFile();
          await openTextFile(path.endsWith('/vplatform.toml') ? path : path.replace(/\/+$/, '') + '/vplatform.toml');
        } },
        { label: 'Set Top Module…', action: () => projectSettings('topModule') },
        { label: 'Project Settings & Libraries…', action: projectSettings },
        { label: 'Inspect Project & Filelists', action: () => focusOrOpenPanel('vp-workspace-project') },
        { separator: true },
        {
          label: 'Open ChipInsight',
          action: async () => { await ctx.command.executeCommand('chipinsight.open'); },
        },
        {
          label: 'Refresh Findings',
          action: async () => {
            await ctx.command.executeCommand('chipinsight.refresh');
            await refreshFindingsCounter();
            focusOrOpenPanel('vp-chipinsight-findings');
            showToast('Findings refreshed');
          },
        },
        {
          label: 'Check LibDB / Constraints Hot-Reload',
          action: async () => {
            await ctx.command.executeCommand('workspace.checkHotReload');
            showToast('Hot-reload check completed');
          },
        },
        {
          label: 'Export SARIF 2.1.0 Report',
          action: async () => {
            await ctx.command.executeCommand('chipinsight.exportSarif');
            showToast('SARIF 2.1.0 export triggered');
          },
        },
        { separator: true },
        { label: 'Open Schematic Viewer', action: () => focusOrOpenPanel('vp-schematic-canvas') },
        { label: 'Open Waveform Viewer', action: () => focusOrOpenPanel('vp-waveform-panel') },
        { label: 'Open AI Fixer Sandbox', action: () => focusOrOpenPanel('vp-ai-fixer-panel') },
        ...(extCommands.length > 0
          ? [
              { separator: true },
              ...extCommands.map((cmd) => ({
                label: cmd.title,
                action: async () => {
                  await ctx.command.executeCommand(cmd.id);
                  showToast(`Completed: ${cmd.title}`);
                },
              })),
            ]
          : []),
      ];
    }

    return [
      { label: 'Quick Guide & Keyboard Shortcuts', shortcut: 'F1', action: () => openHelpModal() },
      { label: 'Workbench & Plugins Overview', action: () => focusOrOpenPanel('vp-welcome') },
    ];
  };

  if (menubarEl) {
    menubarEl.innerHTML = '';
    const brand = document.createElement('span');
    brand.className = 'vp-brand';
    brand.textContent = 'VPlatform';
    menubarEl.append(brand);

    for (const name of ['File', 'Edit', 'View', 'Project', 'Help']) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vp-menu-trigger';
      const translate = () => { btn.textContent = ctx.i18n.t('menu.' + name.toLowerCase(), name); };
      translate();
      ctx.on('i18n/changed', translate);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (openMenuName === name) {
          closeMenus();
          return;
        }
        closeMenus();
        openMenuName = name;
        btn.classList.add('vp-active');
        showDropdownMenu(btn, getMenuItems(name));
      });
      menubarEl.append(btn);
    }
    for (const [zone, rect] of [['left', 'M4 4h4v12H4z'], ['bottom', 'M4 12h12v4H4z'], ['right', 'M12 4h4v12h-4z']] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'vp-tool-btn vp-tool-btn-icon vp-layout-toggle';
      button.innerHTML = `<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
        <rect x="2" y="2" width="16" height="16" rx="2" stroke="currentColor" fill="none"/>
        <path d="${rect}" fill="currentColor"/></svg>`;
      const sync = () => {
        const visible = ctx.layout.isZoneVisible(zone);
        const action = visible ? 'Hide' : 'Show';
        button.title = ctx.i18n.t(`layout.${action.toLowerCase()}.${zone}`, `${action} ${zone} panel`);
        button.setAttribute('aria-label', button.title);
        button.setAttribute('aria-pressed', String(visible));
      };
      sync();
      ctx.on('layout/visibilityChanged', sync);
      ctx.on('i18n/changed', sync);
      button.onclick = () => {
        if (!ctx.layout.listPanels().some(panel => panel.location === zone)) {
          focusOrOpenPanel({ left: 'vp-workspace-files', bottom: 'vp-chipinsight-findings', right: 'vp-chipinsight-review' }[zone]);
        } else ctx.layout.setZoneVisible(zone, !ctx.layout.isZoneVisible(zone));
      };
      menubarEl.append(button);
    }
  }

  // ---------------- Main VEdit-Style Icon Toolbar ----------------
  if (toolbarEl) {
    toolbarEl.innerHTML = '';
    const leftGroup = document.createElement('div');
    leftGroup.className = 'vp-toolbar-group';

    const addToolBtn = (
      parent: HTMLElement,
      iconHtml: string,
      label: string,
      title: string,
      onClick: () => void | Promise<void>,
    ) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vp-tool-btn';
      btn.title = title;
      btn.innerHTML = `${iconHtml}<span>${label}</span>`;
      btn.addEventListener('click', () => void onClick());
      parent.append(btn);
      return btn;
    };

    const addSep = (parent: HTMLElement) => {
      const sep = document.createElement('span');
      sep.className = 'vp-toolbar-sep';
      parent.append(sep);
    };

    addToolBtn(leftGroup, ICONS.folderOpen, 'Open Folder', 'Open RTL Workspace Folder (Ctrl+Shift+O)', promptOpenFolder);
    addToolBtn(leftGroup, ICONS.fileOpen, 'Open File', 'Open File (Ctrl+O)', () => promptOpenFile());
    addToolBtn(leftGroup, ICONS.filelist, 'Import .f', 'Import One or Multiple Project Filelists (Ctrl+Shift+I)', () =>
      promptImportFilelists('project'),
    );
    addToolBtn(leftGroup, ICONS.save, 'Save', 'Save Active Document (Ctrl+S)', async () => {
      const saved = await ctx.command.executeCommand('editor.save');
      updateStatusBar();
      showToast(saved ? 'Saved active document' : 'No active document to save');
    });
    addSep(leftGroup);
    addToolBtn(leftGroup, ICONS.search, 'Search', 'Search in Files (Ctrl+Shift+F)', () =>
      focusOrOpenPanel('vp-search-panel'),
    );
    addToolBtn(leftGroup, ICONS.vcs, 'VCS', 'Open Source Control — SVN / Git (Ctrl+Alt+C)', () =>
      focusOrOpenPanel('vp-vcs-panel'),
    );
    addToolBtn(leftGroup, ICONS.findings, 'ChipInsight', 'Review rules, findings and hierarchy', async () => {
      await ctx.command.executeCommand('chipinsight.open');
    });
    addToolBtn(leftGroup, ICONS.schematic, 'Schematic', 'Open On-Demand Logic Cone Schematic', () =>
      focusOrOpenPanel('vp-schematic-canvas'),
    );
    addToolBtn(leftGroup, ICONS.waveform, 'Waveform', 'Open Zero-Port Waveform Viewer', () =>
      focusOrOpenPanel('vp-waveform-panel'),
    );
    addToolBtn(leftGroup, ICONS.terminal, 'Terminal', 'Open HostCleanEnv Terminal', () =>
      focusOrOpenPanel('vp-terminal-panel'),
    );

    const centerGroup = document.createElement('div');
    centerGroup.className = 'vp-toolbar-center';
    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.className = 'vp-quick-open-pill';
    quickBtn.title = 'Quick Open files (Ctrl+P) or Command Palette (Ctrl+Shift+P)';
    quickBtn.innerHTML = `${ICONS.command}<span class="vp-quick-open-label">Quick Open…</span><kbd class="vp-kbd">Ctrl+P</kbd>`;
    quickBtn.addEventListener('click', () => openQuickPicker('files'));
    centerGroup.append(quickBtn);

    const rightGroup = document.createElement('div');
    rightGroup.className = 'vp-toolbar-group vp-toolbar-right';

    const targetSelect = document.createElement('select');
    targetSelectEl = targetSelect;
    targetSelect.className = 'vp-toolbar-select';
    targetSelect.title = 'Active workspace target';
    targetSelect.addEventListener('change', async () => {
      const requested = targetSelect.value;
      if (!requested || switchingTarget) return;
      switchingTarget = true;
      targetSelect.disabled = true;
      try {
        const snapshot = await ctx.command.executeCommand<TargetSnapshot>('workspace.switchTarget', requested);
        showToast(`Switched target to ${snapshot.targetName}`);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const message = detail.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
        showToast(`Could not switch to ${requested}. ${message}`, 6000, 'error');
      } finally {
        switchingTarget = false;
        updateStatusBar();
      }
    });

    const fontDown = document.createElement('button');
    fontDown.type = 'button';
    fontDown.className = 'vp-tool-btn vp-tool-btn-icon';
    fontDown.textContent = 'A-';
    fontDown.title = 'Decrease UI font size';
    fontDown.addEventListener('click', () => adjustFontSize(-1));

    const fontUp = document.createElement('button');
    fontUp.type = 'button';
    fontUp.className = 'vp-tool-btn vp-tool-btn-icon';
    fontUp.textContent = 'A+';
    fontUp.title = 'Increase UI font size';
    fontUp.addEventListener('click', () => adjustFontSize(1));

    const themeWrap = document.createElement('div');
    themeWrap.className = 'vp-theme-picker-wrap';
    const themeBtn = document.createElement('button');
    themeBtn.type = 'button';
    themeBtn.className = 'vp-tool-btn';
    themeBtn.title = 'Switch VEdit 6-Theme Palette';
    themeBtn.innerHTML = `${ICONS.theme}<span>Theme</span>`;
    themeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (openMenuName === '__theme__') {
        closeMenus();
        return;
      }
      closeMenus();
      openMenuName = '__theme__';
      showDropdownMenu(
        themeBtn,
        PRODUCT_THEMES.map((t) => ({
          label: `${t.name} · ${t.zhName}`,
          swatch: t.accent,
          checked: activeTheme.id === t.id,
          action: () => setTheme(t.id),
        })),
      );
    });
    themeWrap.append(themeBtn);

    const helpBtn = document.createElement('button');
    helpBtn.type = 'button';
    helpBtn.className = 'vp-tool-btn vp-tool-btn-icon';
    helpBtn.title = 'Quick Guide & Shortcuts (F1)';
    helpBtn.innerHTML = ICONS.help;
    helpBtn.addEventListener('click', openHelpModal);

    rightGroup.append(targetSelectEl, fontDown, fontUp, themeWrap);
    rightGroup.append(helpBtn);
    toolbarEl.append(leftGroup, centerGroup, rightGroup);
  }

  // ---------------- Status Bar Click Wiring ----------------
  vncBtn?.addEventListener('click', toggleVncCrisp);
  projectStatusEl?.addEventListener('click', () => void promptOpenFolder());
  vcsStatusEl?.addEventListener('click', () => focusOrOpenPanel('vp-vcs-panel'));
  findingsStatusEl?.addEventListener('click', () => focusOrOpenPanel('vp-chipinsight-findings'));
  themeStatusEl?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const idx = PRODUCT_THEMES.findIndex((t) => t.id === activeTheme.id);
    const next = PRODUCT_THEMES[(idx + 1) % PRODUCT_THEMES.length]!;
    setTheme(next.id);
  });

  // ---------------- Sleek Welcome / Workbench Overview Panel ----------------
  ctx.layout.registerPanelComponent('welcome', (el) => {
    el.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'vp-welcome';

    const hero = document.createElement('div');
    hero.className = 'vp-welcome-hero';
    const h = document.createElement('h2');
    h.className = 'vp-welcome-title';
    h.textContent = 'VPlatform — Engine-Neutral EDA Workbench';
    const sub = document.createElement('p');
    sub.className = 'vp-welcome-sub';
    sub.textContent =
      'Zero-port micro-kernel workbench with VEdit UI-Mosaic cards, high-version Linux private runtime, and offline .vpext plugins.';

    const quickRow = document.createElement('div');
    quickRow.className = 'vp-welcome-actions';
    const browseFolderBtn = document.createElement('button');
    browseFolderBtn.type = 'button';
    browseFolderBtn.className = 'vp-btn vp-btn-primary';
    browseFolderBtn.innerHTML = `${ICONS.folderOpen}<span>Open Workspace Folder…</span>`;
    browseFolderBtn.addEventListener('click', () => void promptOpenFolder());

    const browseFileBtn = document.createElement('button');
    browseFileBtn.type = 'button';
    browseFileBtn.className = 'vp-btn';
    browseFileBtn.innerHTML = `${ICONS.fileOpen}<span>Open HDL File…</span>`;
    browseFileBtn.addEventListener('click', () => void promptOpenFile());

    const importFilelistBtn = document.createElement('button');
    importFilelistBtn.type = 'button';
    importFilelistBtn.className = 'vp-btn';
    importFilelistBtn.innerHTML = `${ICONS.filelist}<span>Import Filelist(s)…</span>`;
    importFilelistBtn.addEventListener('click', () => void promptImportFilelists('project'));

    const shortcutsBtn = document.createElement('button');
    shortcutsBtn.type = 'button';
    shortcutsBtn.className = 'vp-btn';
    shortcutsBtn.innerHTML = `${ICONS.help}<span>Shortcuts (F1)</span>`;
    shortcutsBtn.addEventListener('click', openHelpModal);
    quickRow.append(browseFolderBtn, browseFileBtn, importFilelistBtn, shortcutsBtn);
    hero.append(h, sub, quickRow);

    // Direct path bar for power users & automated smoke scripts.
    const pathCard = document.createElement('section');
    pathCard.className = 'vp-welcome-card';
    const pathTitle = document.createElement('div');
    pathTitle.className = 'vp-card-title';
    pathTitle.textContent = 'Workspace Directory';
    const bar = document.createElement('div');
    bar.className = 'vp-welcome-path-bar';
    const input = document.createElement('input');
    input.id = 'vp-workspace-path';
    input.type = 'text';
    input.className = 'vp-input';
    input.placeholder = '/path/to/rtl-workspace';
    input.value = window.vplatformBridge?.initialWorkspace ?? '';
    const openBtn = document.createElement('button');
    openBtn.id = 'vp-open-workspace-btn';
    openBtn.type = 'button';
    openBtn.className = 'vp-btn vp-btn-primary';
    openBtn.textContent = 'Open';
    openBtn.addEventListener('click', () => void openWorkspacePath(input.value));
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') void openWorkspacePath(input.value);
    });
    bar.append(input, openBtn);

    const statusLine = document.createElement('div');
    statusLine.id = 'vp-welcome-workspace-status';
    statusLine.className = 'vp-welcome-status';
    pathCard.append(pathTitle, bar, statusLine);

    // Plugins & Toolchains summary cards.
    const grid = document.createElement('div');
    grid.className = 'vp-welcome-grid';

    const plugCard = document.createElement('section');
    plugCard.className = 'vp-welcome-card';
    const plugTitle = document.createElement('div');
    plugTitle.className = 'vp-card-title';
    plugTitle.textContent = 'Discovered External Plugins';
    const pluginList = document.createElement('pre');
    pluginList.id = 'vp-welcome-plugin-list';
    pluginList.className = 'vp-welcome-pre';
    plugCard.append(plugTitle, pluginList);

    const toolCard = document.createElement('section');
    toolCard.className = 'vp-welcome-card';
    const toolTitle = document.createElement('div');
    toolTitle.className = 'vp-card-title';
    toolTitle.textContent = 'Toolchain Status';
    const toolList = document.createElement('pre');
    toolList.className = 'vp-welcome-pre';
    toolCard.append(toolTitle, toolList);

    grid.append(plugCard, toolCard);
    wrap.append(hero, pathCard, grid);
    el.append(wrap);

    renderWelcomeState = () => {
      statusLine.textContent = workspaceStatusText;
      const snap = ctx.workspace.getActiveSnapshot();
      if (snap && !input.value) {
        input.value = snap.rootDir;
      }
      const statuses = ctx.pluginLoader.listStatuses();
      pluginList.textContent =
        statuses.length === 0
          ? 'None discovered (set $VPLATFORM_PLUGIN_PATH or place .vpext under plugins/)'
          : statuses
              .map(
                (s) =>
                  `${s.id}@${s.version} [${s.state}]${s.error ? ` — ${s.error}` : ''}`,
              )
              .join('\n');

      toolList.textContent =
        cachedToolchains.length === 0
          ? 'Open a workspace to inspect external EDA toolchains.'
          : cachedToolchains
              .map(
                (t) =>
                  `${t.available ? '✓' : '⚠'} ${t.tool} [${t.source}] ${t.resolvedPath ?? t.note}`,
              )
              .join('\n');
    };
    renderWelcomeState();
  });

  // Open Welcome panel in center and establish deterministic initial focus across the 3 main zones.
  ctx.layout.openPanel({
    id: 'vp-welcome',
    title: 'Workbench',
    component: 'welcome',
    location: 'center',
  });
  focusOrOpenPanel('vp-workspace-files');
  focusOrOpenPanel('vp-chipinsight-findings');
  focusOrOpenPanel('vp-welcome');

  // Reactive workbench bus subscriptions.
  ctx.on('workspace/snapshotChanged', (snapshot) => {
    if (migrateUiPreferences(snapshot.projectUi)) {
      activeTheme = applyProductTheme(loadSavedThemeId(), false);
      currentFontSize = applyUiFontSize(loadSavedFontSize(), false);
      ctx.layout.setVncCrispMode(loadSavedVncCrisp(initialCrisp));
    }
    workspaceStatusText = `Workspace ready: ${snapshot.rootDir} | target=${snapshot.targetName} | files=${snapshot.sourceFiles.length} | top=${snapshot.topModule ?? '(auto)'}`;
    updateStatusBar();
    void activateWorkspacePlugins(snapshot.rootDir);
    void ctx.workspace.getAllToolchainStatuses().then((items) => {
      cachedToolchains = items;
      renderWelcomeState?.();
    });
  });
  ctx.on('analysis/revisionChanged', () => {
    void refreshFindingsCounter();
  });
  ctx.on('editor/documentOpened', (doc) => {
    updateStatusBar();
    void activateLanguagePlugins(doc.languageId);
  });
  ctx.on('editor/bufferDirty', () => {
    updateStatusBar();
  });
  ctx.on('vcs/statusChanged', (ev) => {
    if (!vcsStatusEl) return;
    if (ev.backend === 'none') {
      vcsStatusEl.textContent = 'VCS: —';
      vcsStatusEl.title = 'No Git or Subversion repository detected';
      return;
    }
    const tag = ev.backend.toUpperCase();
    const loc = ev.branch ? ` ${ev.branch}` : '';
    const rev = ev.revision ? ` @ ${ev.revision}` : '';
    const ch = ev.changeCount > 0 ? ` (${ev.changeCount})` : '';
    const file = ev.fileRevision;
    const versions = file ? ` · BASE ${file.base} · Changed ${file.changed}` : '';
    vcsStatusEl.textContent = `${tag}:${loc}${rev}${ch}${versions}`;
    vcsStatusEl.title = `${tag} working tree: ${ev.workingTree ?? ''} (${ev.changeCount} change(s), ${ev.conflictCount} conflict(s))`;
    if (file) vcsStatusEl.title += '\n' + file.path + versions;
  });

  // Global IDE keyboard shortcuts (matching VEdit USER_GUIDE.md).
  window.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || (ev.target instanceof Element && ev.target.closest('.xterm'))) return;
    const mod = ev.ctrlKey || ev.metaKey;
    if (ev.key === 'Escape') {
      closeMenus();
      closeOverlay();
      return;
    }
    if (mod && !ev.altKey && ev.key === ',') {
      ev.preventDefault();
      closeMenus();
      closeOverlay();
      ctx.settings.open();
      return;
    }
    if ((ev.target instanceof Element && ev.target.closest('.vp-editor-group')) || ev.key === 'F6') {
      const key = ev.key.toLowerCase();
      const pane = ev.key === 'F6' ? 'nextGroup' : mod && ev.altKey && key === 'h' ? 'splitRight'
        : mod && ev.shiftKey && key === 'v' ? 'splitDown' : mod && !ev.shiftKey && key === 'w' ? 'close' : '';
      if (pane) {
        ev.preventDefault();
        void ctx.command.executeCommand('editor.' + pane);
        return;
      }
    }
    if (ev.key === 'F1') {
      ev.preventDefault();
      openHelpModal();
      return;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === 'p') {
      ev.preventDefault();
      openQuickPicker('commands');
      return;
    }
    if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'p') {
      ev.preventDefault();
      openQuickPicker('files');
      return;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === 'o') {
      ev.preventDefault();
      void promptOpenFolder();
      return;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === 'i') {
      ev.preventDefault();
      void promptImportFilelists('project');
      return;
    }
    if (mod && ev.altKey && ev.key.toLowerCase() === 'c') {
      ev.preventDefault();
      focusOrOpenPanel('vp-vcs-panel');
      return;
    }
    if (mod && !ev.shiftKey && ev.key.toLowerCase() === 'o') {
      ev.preventDefault();
      void promptOpenFile();
      return;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === 'm') {
      ev.preventDefault();
      focusOrOpenPanel('vp-vedit-problems');
      return;
    }
    if (mod && ev.shiftKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      focusOrOpenPanel('vp-search-panel');
      return;
    }
    if (mod && !ev.shiftKey && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      void ctx.command.executeCommand('editor.save').then((saved) => {
        updateStatusBar();
        if (saved) showToast('Saved active document');
      });
    }
  });

  updateStatusBar();

  if (bridge.mode === 'mock') {
    if (ipcEl) ipcEl.textContent = 'IPC: standalone preview';
    return;
  }

  let connectionRevision = 0;
  const showDisconnected = (reason: string): void => {
    connectionRevision += 1;
    ctx.activity.record({ source: 'Host', level: 'error', message: 'Disconnected · ' + reason });
    if (ipcEl) ipcEl.textContent = `IPC: disconnected — ${reason}`;
  };
  const initializeHost = async (): Promise<void> => {
    const revision = ++connectionRevision;
    try {
      const ping = await bridge.request<
        Record<string, never>,
        { ok: boolean; version: string; tcp_listeners: number }
      >('host/ping', {});
      if (revision !== connectionRevision) return;
      if (ipcEl) ipcEl.textContent = `IPC: ${bridge.mode} v${ping.version} (tcp_listeners=${ping.tcp_listeners})`;

      const report = await bridge.request<
        { refresh: boolean },
        { active: DiscoveredPluginRecord[]; skipped?: { path: string; reason: string }[] }
      >('host/plugins.list', { refresh: true });
      if (revision !== connectionRevision) return;
      for (const skipped of report.skipped ?? []) {
        ctx.activity.record({ source: 'Plugin discovery', level: 'warn',
          message: skipped.path + ' · ' + skipped.reason,
          span: skipped.path.endsWith('/plugin.toml') ? createSourceSpan1Based({
            file: skipped.path, start_line: 1, start_col: 1, end_line: 1, end_col: 1,
          }) : undefined });
      }
      // Recovery must also work when opening the file triggers a flood of diagnostics.
      if (!basicEditor) ctx.pluginLoader.registerDiscovered(report.active);
      await ctx.pluginLoader.activateForEvent('onProfile:rtl-dev');
      for (const doc of ctx.get('editor')?.getOpenDocuments() ?? []) {
        await activateLanguagePlugins(doc.languageId);
      }
      cachedToolchains = await ctx.workspace.getAllToolchainStatuses();
      if (revision !== connectionRevision) return;
      refreshPluginStatus();

      const rootDir = ctx.workspace.getActiveSnapshot()?.rootDir ?? window.vplatformBridge?.initialWorkspace;
      if (rootDir) {
        if (rootDir.split('/').pop() === 'vplatform.toml') await openTextFile(rootDir);
        await openWorkspacePath(rootDir);
      }
    } catch (err) {
      if (revision === connectionRevision) showDisconnected(err instanceof Error ? err.message : String(err));
    }
  };
  ctx.transport.onNotification<{ reason: string }>('host/transport.closed', ({ reason }) => showDisconnected(reason));
  ctx.transport.onNotification('host/transport.connected', () => void initializeHost());
  if (window.vplatformBridge?.isConnected === false) {
    showDisconnected(window.vplatformBridge.connectionError ?? 'Host connection unavailable');
  } else {
    await initializeHost();
  }
}

void main();
