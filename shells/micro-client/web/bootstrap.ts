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

  ctx.layout.registerPanelComponent('welcome', (el) => {
    el.innerHTML = '';
    const h = document.createElement('h3');
    h.textContent = 'VPlatform — Engine-Neutral EDA Micro-Kernel';
    const p = document.createElement('p');
    p.textContent =
      'Zero-port IPC active. External plugins load offline via app://plugins/<id>/web/index.mjs.';
    el.append(h, p);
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
  } else if (ipcEl) {
    ipcEl.textContent = 'IPC: standalone preview';
  }
}

void main();
