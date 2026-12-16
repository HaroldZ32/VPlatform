import 'cordis';
import type {
  ActiveInstanceContext,
  ActivityService,
  AiHarnessService,
  CommandService,
  ConeSubgraph,
  ContextMenuService,
  DaemonSupervisorService,
  DiagnosticService,
  EditorDocumentState,
  EditorService,
  HierarchyService,
  HostTransport,
  LayoutService,
  LocalizationService,
  LspRouterService,
  PluginLoaderService,
  SchematicChangeReason,
  SchematicGraphChangeMode,
  SchematicService,
  SettingsService,
  SourceMapService,
  TargetSnapshot,
  TaskService,
  VcsStatusSummaryEvent,
  WaiverService,
  WatchedAssetChange,
  WaveformService,
  WorkspaceService,
} from './types.js';

declare module 'cordis' {
  interface Context {
    activity: ActivityService;
    transport: HostTransport;
    daemon: DaemonSupervisorService;
    layout: LayoutService;
    i18n: LocalizationService;
    command: CommandService;
    settings: SettingsService;
    contextMenu: ContextMenuService;
    workspace: WorkspaceService;
    lsp: LspRouterService;
    sourcemap: SourceMapService;
    hierarchy: HierarchyService;
    editor: EditorService;
    diagnostics: DiagnosticService;
    waiver: WaiverService;
    schematic: SchematicService;
    waveform: WaveformService;
    task: TaskService;
    ai: AiHarnessService;
    pluginLoader: PluginLoaderService;
  }

  interface Events {
    'activity/changed'(): void;
    'settings/pagesChanged'(): void;
    'settings/open'(id?: string, focus?: string): void;
    'workspace/snapshotChanged'(snapshot: TargetSnapshot): void;
    'workspace/assetsReloaded'(ev: {
      snapshotId: string;
      targetName: string;
      changedAssets: WatchedAssetChange[];
    }): void;
    'analysis/providersChanged'(): void;
    'analysis/progressChanged'(providerId: string): void;
    'analysis/revisionChanged'(ev: {
      providerId: string;
      revision: number;
      snapshotId: string;
      activeFindings: number;
      waivedFindings: number;
      affectedUris: string[];
    }): void;
    'hierarchy/activeInstanceChanged'(ctx: ActiveInstanceContext): void;
    'i18n/changed'(locale: string): void;
    'editor/activeDocumentChanged'(document: EditorDocumentState | undefined): void;
    'layout/visibilityChanged'(): void;
    'editor/documentOpened'(document: EditorDocumentState): void;
    'editor/documentClosed'(document: EditorDocumentState): void;
    'editor/inlineCompletionCancelled'(): void;
    'editor/bufferDirty'(ev: {
      uri: string;
      languageId: string;
      version: number;
      isDirty: boolean;
    }): void;
    'lsp/serverRegistered'(ev: { id: string; languageIds: string[] }): void;
    'lsp/serverUnregistered'(ev: { id: string; languageIds: string[] }): void;
    'waveform/cursorChanged'(ev: { timePs: bigint; timescale: string }): void;
    'schematic/graphChanged'(ev: {
      graph: ConeSubgraph;
      mode: SchematicGraphChangeMode;
      reason: SchematicChangeReason;
    }): void;
    'schematic/graphCleared'(): void;
    'schematic/liveValuesUpdated'(ev: {
      timePs: bigint;
      values: ReadonlyMap<string, string>;
    }): void;
    'task/artifactProduced'(ev: {
      taskId: string;
      ownerPluginId: string;
      kind: 'rtl-generated' | 'waveform-dumped' | 'test-report' | 'sarif-exported';
      paths: string[];
      metadata?: Record<string, unknown>;
    }): void;
    'vcs/statusChanged'(ev: VcsStatusSummaryEvent): void;
  }
}
