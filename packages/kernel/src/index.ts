import { Context } from 'cordis';
import type { HostTransport } from '@vplatform/contracts';
import { LayoutKernelService } from './layout.js';
import { ActivityKernelService, observeDaemons } from './activity.js';
import {
  createPluginModuleResolver,
  PluginLoaderKernelService,
  type PluginAssetUrl,
  type PluginModuleResolver,
} from './pluginLoader.js';
import {
  AiHarnessKernelService,
  CommandKernelService,
  ContextMenuKernelService,
  DaemonClientService,
  DiagnosticKernelService,
  HierarchyKernelService,
  LspRouterKernelService,
  LocalizationKernelService,
  SchematicKernelService,
  SettingsKernelService,
  SourceMapKernelService,
  TaskClientService,
  TransportService,
  WaiverKernelService,
  WaveformKernelService,
  WorkspaceClientService,
} from './services.js';

export { InMemoryHostTransport } from './mockTransport.js';
export { LayoutKernelService } from './layout.js';
export { ContextMenuKernelService } from './services.js';
export {
  PluginLoaderKernelService,
  extractCordisPluginExport,
  type PluginModuleResolver,
} from './pluginLoader.js';

export interface WorkbenchKernelOptions {
  readonly activityStorage?: Pick<Storage, 'getItem' | 'setItem'>;
  readonly transport: HostTransport;
  readonly container?: HTMLElement;
  readonly vncCrisp?: boolean;
  readonly pluginResolver?: PluginModuleResolver;
  readonly pluginAssetUrl?: PluginAssetUrl;
}

/**
 * Bootstraps the engine-neutral Cordis micro-kernel with all standard platform services.
 */
export async function createWorkbenchKernel(options: WorkbenchKernelOptions): Promise<Context> {
  const root = new Context();

  await root.use(LocalizationKernelService);
  await root.use(ActivityKernelService, { storage: options.activityStorage });
  await root.use(TransportService, options.transport);
  observeDaemons(root);
  await root.use(DaemonClientService);
  await root.use(WorkspaceClientService);
  await root.use(LspRouterKernelService);
  await root.use(SourceMapKernelService);
  await root.use(HierarchyKernelService);
  await root.use(DiagnosticKernelService);
  await root.use(WaiverKernelService);
  await root.use(SchematicKernelService);
  await root.use(WaveformKernelService);
  await root.use(TaskClientService);
  await root.use(AiHarnessKernelService);
  await root.use(CommandKernelService);
  await root.use(SettingsKernelService);
  await root.use(ContextMenuKernelService);
  await root.use(LayoutKernelService, {
    container: options.container,
    vncCrisp: options.vncCrisp,
  });
  await root.use(
    PluginLoaderKernelService,
    options.pluginResolver ?? createPluginModuleResolver(options.pluginAssetUrl),
  );

  return root;
}
