import type { DiscoveredPluginRecord, HostTransport } from '@vplatform/contracts';
import { InMemoryHostTransport, createWorkbenchKernel } from '@vplatform/kernel';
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

interface PreloadBridge extends HostTransport {
  vncCrispDefault?: boolean;
  initialWorkspace?: string;
}

declare global {
  interface Window {
    vplatformBridge?: PreloadBridge;
  }
}

async function main(): Promise<void> {
  const rootEl = document.getElementById('vp-workbench-root');
  const ipcEl = document.getElementById('vp-status-ipc');
  const pluginsEl = document.getElementById('vp-status-plugins');
  const vncBtn = document.getElementById('vp-vnc-toggle');
  if (!rootEl) return;

  const bridge: HostTransport = window.vplatformBridge ?? new InMemoryHostTransport();
  const initialCrisp = Boolean(window.vplatformBridge?.vncCrispDefault);

  const ctx = await createWorkbenchKernel({
    transport: bridge,
    container: rootEl,
    vncCrisp: initialCrisp,
  });

  await ctx.use(WorkspacePlugin);
  await ctx.use(VEditEditorService);
  await ctx.use(ChipInsightPlugin);
  await ctx.use(SchematicPlugin);
  await ctx.use(SearchPlugin, { openPanelOnStart: true });
  await ctx.use(VcsPlugin, { openPanelOnStart: true });
  await ctx.use(TerminalPlugin, { openPanelOnStart: true });
  await ctx.use(FimPlugin);
  await ctx.use(AiFixerPlugin);
  await ctx.use(WaveformPlugin);

  const updateVncLabel = () => {
    if (vncBtn) {
      vncBtn.textContent = `VNC Crisp: ${ctx.layout.isVncCrispMode() ? 'ON' : 'OFF'}`;
    }
  };
  updateVncLabel();
  vncBtn?.addEventListener('click', () => {
    ctx.layout.setVncCrispMode(!ctx.layout.isVncCrispMode());
    updateVncLabel();
  });

  let workspaceStatusText = 'No workspace opened yet.';
  let renderWelcomeState: (() => void) | undefined;

  async function openWorkspacePath(targetPath: string): Promise<void> {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    try {
      workspaceStatusText = `Opening ${trimmed}...`;
      renderWelcomeState?.();
      const opened = await ctx.workspace.openWorkspace(trimmed);
      const snap = opened.snapshot;
      workspaceStatusText = `Workspace ready: ${snap.rootDir} | target=${snap.targetName} | files=${snap.sourceFiles.length} | top=${snap.topModule ?? '(auto)'}`;
    } catch (err) {
      workspaceStatusText = `Open failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    renderWelcomeState?.();
  }

  ctx.layout.registerPanelComponent('welcome', (el) => {
    el.innerHTML = '';
    const h = document.createElement('h3');
    h.textContent = 'VPlatform — Engine-Neutral EDA Micro-Kernel';
    const p = document.createElement('p');
    p.textContent =
      'Zero-port IPC active. External plugins load offline via app://plugins/<id>/web/index.mjs.';

    const bar = document.createElement('div');
    bar.style.display = 'flex';
    bar.style.gap = '8px';
    bar.style.margin = '12px 0';

    const input = document.createElement('input');
    input.id = 'vp-workspace-path';
    input.type = 'text';
    input.placeholder = '/path/to/rtl-workspace';
    input.value = window.vplatformBridge?.initialWorkspace ?? '';
    input.style.flex = '1';
    input.style.padding = '4px 8px';
    input.style.background = '#0f1217';
    input.style.color = '#dde3ee';
    input.style.border = '1px solid #2c3442';

    const openBtn = document.createElement('button');
    openBtn.id = 'vp-open-workspace-btn';
    openBtn.type = 'button';
    openBtn.textContent = 'Open Workspace';
    openBtn.style.padding = '4px 12px';
    openBtn.style.cursor = 'pointer';
    openBtn.addEventListener('click', () => {
      void openWorkspacePath(input.value);
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        void openWorkspacePath(input.value);
      }
    });
    bar.append(input, openBtn);

    const statusLine = document.createElement('div');
    statusLine.id = 'vp-welcome-workspace-status';
    statusLine.style.marginBottom = '10px';

    const pluginList = document.createElement('pre');
    pluginList.id = 'vp-welcome-plugin-list';
    pluginList.style.margin = '0';
    pluginList.style.padding = '8px';
    pluginList.style.border = '1px solid #2c3442';
    pluginList.style.background = '#0f1217';

    renderWelcomeState = () => {
      statusLine.textContent = workspaceStatusText;
      const statuses = ctx.pluginLoader.listStatuses();
      pluginList.textContent =
        statuses.length === 0
          ? 'External plugins: none discovered (set $VPLATFORM_PLUGIN_PATH or drop .vpext under plugins/)'
          : statuses
              .map(
                (s) =>
                  `${s.id}@${s.version} [${s.state}]${s.error ? ` — ${s.error}` : ''}`,
              )
              .join('\n');
    };
    renderWelcomeState();

    el.append(h, p, bar, statusLine, pluginList);
  });

  ctx.layout.openPanel({
    id: 'vp-welcome',
    title: 'Workbench',
    component: 'welcome',
  });

  if (bridge.mode !== 'mock') {
    const ping = await bridge.request<
      Record<string, never>,
      { ok: boolean; version: string; tcp_listeners: number }
    >('host/ping', {});
    if (ipcEl) {
      ipcEl.textContent = `IPC: ${bridge.mode} v${ping.version} (tcp_listeners=${ping.tcp_listeners})`;
    }

    const report = await bridge.request<
      { refresh: boolean },
      { active: DiscoveredPluginRecord[] }
    >('host/plugins.list', { refresh: true });
    ctx.pluginLoader.registerDiscovered(report.active);
    await ctx.pluginLoader.activateForEvent('onProfile:rtl-dev');

    if (pluginsEl) {
      const statuses = ctx.pluginLoader.listStatuses();
      const activeCount = statuses.filter((s) => s.state === 'active').length;
      const degradedCount = statuses.filter((s) => s.state === 'degraded').length;
      pluginsEl.textContent = `Plugins: ${statuses.length} discovered, ${activeCount} active, ${degradedCount} degraded`;
    }
    renderWelcomeState?.();

    const initialWs = window.vplatformBridge?.initialWorkspace;
    if (initialWs) {
      await openWorkspacePath(initialWs);
    }
  } else if (ipcEl) {
    ipcEl.textContent = 'IPC: standalone preview';
  }
}

void main();
