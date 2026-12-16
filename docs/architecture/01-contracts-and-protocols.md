# VPlatform 核心契约与跨进程协议规范（Core Contracts & Protocol Spec v1.1）

> **文档状态**：Contract Specification（v1.1 — 100% 引擎中立与多语言扩展预留版）  
> **关联文档**：[总体系统架构蓝图](./00-system-blueprint.md) | [插件扩展公约与外部插件规范](./02-plugin-extension-spec.md) | [实施路线图与门禁规范](./03-roadmap-and-migration-plan.md)  
> **核心铁律**：`@vplatform/contracts` 定义的全部数据结构、服务接口与事件名保持 **100% 引擎与厂商中立**；任何静态分析引擎（如 `CI-VeriCore`、Verilator、SpyGlass）、上游硬件生成器（SpinalHDL / Chisel）或下游验证框架（Python `cocotb`）均通过实现下述 Provider 契约平等接入。

---

## 0. Contract 0：双通道零端口传输（`HostTransport`）与通用 `DaemonSupervisor`（`ctx.daemon`）

### 0.1 跨进程物理帧格式（`crates/vp-protocol`）

前端与 `vplatform-host` 之间强制走**双通道帧协议**，彻底解耦外壳形态（微端 `stdio` / Tauri `Channel` / 未来 SSH 远程）：

1. **控制信道（`stdin/stdout`）**：标准 JSON-RPC 2.0，采用 `Content-Length: <N>\r\n\r\n<UTF-8 JSON>` 帧头。
2. **高速二进制信道（微端 `fd 3/4` 或 Tauri `Channel<Vec<u8>>`）**：小端定长包头 + 原始字节载荷，前端直接零拷贝映射为 `Uint8Array` / `ArrayBuffer`：

```rust
/// 二进制信道帧头（固定 9 字节，Little-Endian）
/// Wire layout: [stream_id: u32][flags: u8][payload_len: u32][payload: [u8; payload_len]]
pub struct BinaryFrameHeader {
    pub stream_id: u32,    // 与控制信道分配的流 ID 绑定（如波形 LOD 桶、PTY 字节流）
    pub flags: u8,         // bit0: END_OF_STREAM, bit1: ERROR, bit2: COMPRESSED_ZSTD
    pub payload_len: u32,  // 后续原始字节长度
}
```

### 0.2 前端 `HostTransport` 抽象接口

```ts
export type Dispose = () => void;

export interface HostTransport {
  readonly mode: 'micro-client-stdio' | 'tauri-ipc' | 'remote-ssh-stdio';
  request<TParams, TResult>(method: string, params: TParams): Promise<TResult>;
  notify<TParams>(method: string, params: TParams): void;
  onNotification<TParams>(method: string, handler: (params: TParams) => void): Dispose;
  openBinaryStream(
    streamId: number,
    onChunk: (payload: Uint8Array, flags: number) => void,
  ): { write(data: Uint8Array): void; close(): void };
}
```

### 0.3 通用受管侧车监管契约（`DaemonSupervisorService` / `ctx.daemon`）

`vplatform-host` 不硬编码任何具体 EDA 守护进程，而是向所有内置与外部插件暴露**通用 Daemon 监管原语**：

```ts
export type ExecEnvMode = 'platform-bundled' | 'host-clean';
export type DaemonTransportKind = 'unix-socket' | 'stdio';
export type DaemonFramingKind = 'jsonrpc-content-length' | 'ndjson' | 'raw-binary';

export interface DaemonLaunchSpec {
  readonly daemonId: string;           // 命名空间唯一标识，如 "vp-plugin-vericore:main"
  readonly pluginId: string;
  readonly command: string;            // 支持相对插件目录或按统一优先级解析
  readonly args: string[];
  readonly cwd?: string;
  readonly envMode: ExecEnvMode;       // 私有高版本 glibc 闭包 vs 净化还原宿主环境
  readonly extraEnv?: Record<string, string>;
  readonly transport: DaemonTransportKind; // unix-socket 自动分配 /tmp/vplatform-$UID/<id>-<pid>.sock (0700)
  readonly framing: DaemonFramingKind;
  readonly multiplexed: boolean;       // true: 同一插件多个消费方共享唯一持久连接，解决单连接通知回推问题
  readonly maxMemoryMb?: number;
  readonly restartPolicy?: 'never' | 'on-crash';
}

export interface DaemonHandle {
  readonly daemonId: string;
  readonly pid: number;
  request<TParams, TResult>(method: string, params: TParams, options?: { timeoutMs: number }): Promise<TResult>;
  notify<TParams>(method: string, params: TParams): void;
  onNotification<TParams>(method: string, handler: (params: TParams) => void): Dispose;
  stop(): Promise<void>;
}

export interface DaemonSupervisorService {
  ensureStarted(spec: DaemonLaunchSpec): Promise<DaemonHandle>;
  getStatus(daemonId: string): Promise<'stopped' | 'starting' | 'running' | 'degraded'>;
  stop(daemonId: string): Promise<void>;
}
```

`DaemonHandle.request` 省略第三个参数时沿用 30 秒默认等待时间。传入非负整数 `timeoutMs` 时，宿主按接收顺序发送请求，异步等待回复，期间可以处理停止和文件操作。零表示等待到收到回复或会话关闭。等待超时只结束本次调用，不会取消引擎任务。每个进程最多同时保留 64 个待处理请求。

* **设计价值**：任何有状态的常驻计算引擎插件（如 `vp-plugin-vericore`、`metals`、`ruff server`、或企业私有 `.fsdb` 侧车）均可声明 `multiplexed: true`，由宿主统一完成 0 端口 Unix Socket 绑定、`EPIPE` 容错、健康监控以及主窗口关闭时的 `EOF` 级联进程树回收。

---

## 1. Contract 1：Workspace & TargetSnapshot 契约（`ctx.workspace` / `vp-workspace`）

`crates/vp-workspace` 统一负责工程描述、多 Target 视图及复杂工业 `.f / -F` 解析，向下游所有引擎与验证插件广播不可变的 `TargetSnapshot`，彻底杜绝每个插件各自重复解析 filelist。

```ts
export type TargetKind = 'lint' | 'sim' | 'formal' | 'synth' | 'custom';

export interface FilelistDiagnostic {
  readonly file: string;
  readonly line: number; // 1-based
  readonly code:
    | 'var.undefined'
    | 'var.syntax'
    | 'path.missing'
    | 'include.cycle'
    | 'include.max_depth'
    | 'directive.unknown';
  readonly message: string;
  readonly missingVarName?: string;
}

/** 预留扩展槽 1：上游硬件生成器描述（供独立插件如 vp-ext-scala-hdl 消费） */
export interface GeneratorSpec {
  readonly id: string;
  readonly kind: string;               // e.g. "chisel-mill" | "chisel-sbt" | "spinal-sbt" | "spinal-scalacli" | "custom"
  readonly workingDir: string;
  readonly offline: boolean;
  readonly emittedFilelist?: string;   // 生成完毕后自动触发刷新加载的目标 .f 路径
  readonly emittedRtlDir?: string;
  readonly options?: Record<string, unknown>;
}

/** 预留扩展槽 2：下游验证/仿真套件描述（供独立插件如 vp-ext-cocotb 消费） */
export interface SimVerificationSpec {
  readonly id: string;
  readonly framework: string;          // e.g. "cocotb" | "uvm" | "verilator-cpp"
  readonly simulator: string;          // e.g. "verilator" | "vcs" | "icarus" | "xcelium"
  readonly testEntries: string[];      // e.g. ["tb/test_alu.py"]
  readonly waveFormat?: 'fst' | 'vcd' | 'fsdb';
  readonly envMode?: ExecEnvMode;      // 默认 'host-clean'（匹配宿主商业仿真器与 Python venv）
  readonly extraArgs?: string[];
  readonly options?: Record<string, unknown>;
}

export interface TargetSnapshot {
  readonly snapshotId: string;         // 内容寻址哈希，供契约 6 溯源
  readonly targetName: string;
  readonly kind: TargetKind;
  readonly rootDir: string;
  readonly topModule?: string;
  readonly paramOverrides: Record<string, string>;
  readonly filelists: string[];       // 包含 -f / -F 递归引用的全部已解析列表
  readonly autoFilelists?: string[];  // 未配置 filelists 时自动发现的根目录入口，供编辑和保存
  readonly projectFilelists?: string[];
  readonly targetFilelists?: string[];
  readonly defaultTarget?: string;
  readonly projectTopModule?: string;
  readonly targetTopModule?: string;
  readonly projectUi?: { theme?: string; fontSize?: number; vncCrisp?: boolean };
  readonly libSearchPaths?: string[];  // 当前 Target 的原始搜索路径，保留变量引用
  readonly libNames?: string[];
  readonly resolvedLibDirs?: string[]; // 展开后的有序搜索目录
  readonly sourceFiles: string[];      // 展开并去重保序的绝对路径列表
  readonly externalFiles: string[];    // 来自 .f 但位于 rootDir 之外的公共 IP（UI 归入 From filelist (N)）
  readonly includeDirs: string[];      // -I / +incdir+
  readonly libDirs?: readonly string[]; // -y
  readonly librarySourceFiles?: readonly string[]; // 指定的 HDL 模型及 -y / +libext+ 解析结果
  readonly defines: string[];          // -D / +define+（NAME 或 NAME=VALUE）
  readonly libdbPaths: string[];       // 可选 .lib / .libdb 路径
  readonly constraintPaths: string[];  // 可选 SGDC / SDC / UPF 约束文件路径
  readonly policyPaths: string[];      // 可选规则策略文件路径（由具体分析插件按需认领）
  readonly waiverPaths: string[];      // 可选外部豁免文件路径（由具体 Waiver 插件按需认领）
  readonly variables: Record<string, string>; // 工程变量表（优先级 > 宿主环境变量）
  readonly missingVariables: string[]; // 批量收集供弹窗补齐，绝不静默丢行
  readonly diagnostics: FilelistDiagnostic[];
  readonly generators?: GeneratorSpec[];
  readonly verification?: SimVerificationSpec[];
}

export interface ToolchainStatusItem {
  readonly providerId: string;
  readonly tool: string;
  readonly available: boolean;
  readonly source: 'explicit' | 'platform-bundled' | 'plugin-pack' | 'local-checkout' | 'host-path' | 'env' | 'missing';
  readonly resolvedPath?: string;
  readonly note: string;
}

export interface WorkspaceService {
  getActiveSnapshot(): TargetSnapshot | undefined;
  saveProject?(settings: ProjectSettings): Promise<WorkspaceOpenResult>;
  switchTarget(targetName: string): Promise<TargetSnapshot>;
  reload(): Promise<TargetSnapshot>;
  updateVariables(vars: Record<string, string>): Promise<TargetSnapshot>;
  registerToolchainStatusProvider(
    providerId: string,
    provider: () => Promise<ToolchainStatusItem[]>,
  ): Dispose;
  getAllToolchainStatuses(): Promise<ToolchainStatusItem[]>;
}
```

* `host/workspace.saveProject` 接收 [ProjectSettings](../../packages/contracts/src/types.ts)，校验当前快照、磁盘上的工程配置和 filelist，原子写入根目录 `vplatform.toml`，激活编辑的 Target 并返回新的工作区快照。已有的其他 Target 保留。库名按搜索路径顺序解析，HDL 模型进入 `librarySourceFiles`，单元库进入 `libdbPaths`。配置样例见 [README](../../README.md)。
* 编辑器打开文件时可在 `host/fs.readText` 中指定 `independent: true`，允许读取结果在耗时的 `host/workspace.open` 之前返回。保存前的内容核对和写入仍走串行队列。
* **Filelist 解析硬规则**：支持 `$NAME` / `${NAME}` / `$(NAME)` / `$$` / `~/` 展开（工程变量表 > OS 环境变量，`HOME` 始终取环境）；严格区分 **`-f`（相对顶层基准目录）** 与 **`-F`（相对当前子 `.f` 文件所在目录）**；嵌套深度上限 16 层并检测环链；不因缺失可选文件或工具报错阻塞，仅在文件**存在但不可读/语法损坏**时报错。
* **解耦订阅机制**：`ctx.workspace` 变更时仅向总线广播 `'workspace/snapshotChanged'`，由所有感兴趣的引擎插件（如 `vp-plugin-vericore`、`vp-ext-cocotb`、`vp-ext-verilator`）各自消费翻译。

---

## 2. Contract 2：规范双坐标系、多语言 LSP 路由、`SourceMap` 与 Editor 契约

### 2.1 引擎中立双坐标系与 CJK 编码换算防呆

底层编译器/解析器通常产出 **1-based 行号与 UTF-8 字节/字符列**。平台使用 **0-based 行号与 UTF-16 码元列** 传递 LSP 位置。Monaco 使用从 1 开始的行号与 UTF-16 码元列。`@vplatform/contracts` 使用中立 Branded Types 强制区分并统一处理含中文注释行的列偏移换算：

```ts
/** 通用 EDA 后端坐标（1-based 行，UTF-8 列） */
export interface SourceSpan1Based {
  readonly __coordBrand: 'eda-1based-utf8';
  readonly file: string;
  readonly start_line: number; // >= 1
  readonly start_col: number;  // >= 1
  readonly end_line: number;   // >= start_line
  readonly end_col: number;    // >= start_col (if same line)
}

/** 标准 LSP 3.17 坐标（0-based 行，UTF-16 code-unit 列） */
export interface LspRange0Based {
  readonly __coordBrand: 'lsp-0based-utf16';
  readonly uri: string;
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
}

export interface CoordinateConverter {
  toLspRange(span: SourceSpan1Based, getLineText: (file: string, line1: number) => string | undefined): LspRange0Based;
  toOneBasedSpan(range: LspRange0Based, getLineText: (uri: string, line0: number) => string | undefined): SourceSpan1Based;
}
```

### 2.2 规范对象锚点与全局实例上下文（`ctx.hierarchy`）

```ts
export interface ObjectAnchor {
  readonly hier_path: string;            // e.g. "top.u_core.u_alu.res_o"
  readonly bit_range?: [number, number]; // [msb, lsb]
  readonly module_name: string;
  readonly ast_fingerprint?: string;     // 结构指纹（抗行号漂移）
}

export interface ActiveInstanceContext {
  readonly providerId: string;
  readonly revision: number;
  readonly activeHierPath: string;
  readonly moduleName: string;
  readonly resolvedParams: Record<string, string>;
}

export interface HierarchyNodeSummary {
  readonly module: string;
  readonly instanceName?: string;
  readonly hierPath: string;
  readonly file?: string;
  readonly children: string[];
  readonly activeFindings: number;
}

export interface SignalTraceQuery {
  readonly moduleName: string;
  readonly signal: string;
  readonly instancePath?: string;
  readonly direction: 'drivers' | 'loads';
  readonly mode?: 'navigate' | 'tree'; // 默认直接连接，navigate 跳过纯连线，tree 保留中间节点
}

export interface SignalTrace {
  readonly instancePaths: string[];
  readonly truncated: boolean;
  readonly graph?: ConeSubgraph;
  readonly edges: Array<{
    readonly from: string;
    readonly to: string;
    readonly kind: string;
    readonly span?: SourceSpan1Based;
  }>;
}

export interface HierarchyProvider {
  readonly id: string;
  readonly priority?: number;
  getTree(rootFilter?: string): Promise<HierarchyNodeSummary[]>;
  resolveSymbol?(query: { span?: SourceSpan1Based; hierPath?: string }): Promise<ObjectAnchor[]>;
  traceSignal?(query: SignalTraceQuery): Promise<SignalTrace | undefined>;
}

export interface HierarchyService {
  registerProvider(provider: HierarchyProvider): Dispose;
  getTree(rootFilter?: string): Promise<HierarchyNodeSummary[]>;
  traceSignal?(query: SignalTraceQuery): Promise<SignalTrace | undefined>;
  getActiveInstance(): ActiveInstanceContext | undefined;
  setActiveInstance(ctx: ActiveInstanceContext): void;
}
```

### 2.3 多语言 LSP 路由契约（预留钩子 1：`LspRouterService` / `ctx.lsp`）

`plugin-vedit` 严禁写死全局唯一 LSP；所有语言服务均按 `languageId` 动态注册至 `ctx.lsp`，支持 SystemVerilog / Verilog、VHDL、Scala、Python、Tcl 同窗共存与优先级仲裁：

```ts
export interface LspServerRegistration {
  readonly id: string;                 // e.g. "vericore-sv-lsp" | "metals-scala" | "ruff-python"
  readonly languageIds: string[];      // e.g. ["systemverilog", "verilog"] | ["scala"] | ["python"]
  readonly priority?: number;          // 同语言多个服务时高优先级胜出
  readonly request: <TParams, TResult>(method: string, params: TParams) => Promise<TResult>;
  readonly notify: <TParams>(method: string, params: TParams) => void;
  readonly onNotification?: <TParams>(method: string, handler: (params: TParams) => void) => Dispose;
  readonly largeFileDebounceMs?: number; // 大文件默认 50ms 合并防抖，补全请求前立即同步
  readonly triggerCharacters?: string[]; // e.g. [".", ":"]
}

export interface LspRouterService {
  registerLanguageServer(reg: LspServerRegistration): Dispose;
  getActiveServer(languageId: string): LspServerRegistration | undefined;
  listServers(): ReadonlyArray<LspServerRegistration>;
  request<TParams, TResult>(languageId: string, method: string, params: TParams): Promise<TResult | undefined>;
  notify<TParams>(languageId: string, method: string, params: TParams): void;
}
```

服务注册和卸载后，路由分别发出 `lsp/serverRegistered` 和 `lsp/serverUnregistered`，事件包含 `id` 和 `languageIds`。VEdit 为当前语言的活动服务注册 Monaco 补全提供方。服务切换时会同步已打开的文档并更新触发字符。标准编辑器通过 `textDocument/completion` 发送文档 URI、从 0 开始的 UTF-16 位置和触发上下文，接受候选数组、`CompletionList` 或 `null`。Monaco 的行号和列号从 1 开始，转换在编辑器边界完成。

### 2.4 跨层源码映射契约（预留钩子 3：`SourceMapService` / `ctx.sourcemap`）

为上游硬件生成器（Chisel / FIRRTL / `firtool` 的 `// @[Foo.scala 42:18]`、SpinalHDL 的 `// @ Foo.scala l12`、或脚本生成 RTL）预留标准双向回跳与违例投影槽位：

```ts
export interface UpstreamSourceMapping {
  readonly generator: string;          // e.g. "chisel-firtool" | "spinalhdl" | "ralgen"
  readonly generatedSpan: SourceSpan1Based;
  readonly upstreamSpan: SourceSpan1Based;
  readonly callStack?: SourceSpan1Based[];
}

export interface SourceMapProvider {
  readonly id: string;
  supportsGeneratedFile(filePath: string): boolean;
  mapToUpstream(generated: SourceSpan1Based): Promise<UpstreamSourceMapping | undefined>;
  mapToGenerated?(upstream: SourceSpan1Based): Promise<UpstreamSourceMapping[]>;
}

export interface SourceMapService {
  registerProvider(provider: SourceMapProvider): Dispose;
  resolveUpstream(generated: SourceSpan1Based): Promise<UpstreamSourceMapping | undefined>;
  resolveGenerated(upstream: SourceSpan1Based): Promise<UpstreamSourceMapping[]>;
}
```

### 2.5 零特权 `EditorService`（`ctx.editor`）

```ts
export interface PatchVerificationBadge {
  readonly verifierId: string;         // 引擎中立校验器 ID（由任意分析插件注册）
  readonly verifierName: string;       // 展示名
  readonly revision: number;
  readonly passed: boolean;
  readonly resolvedRuleIds: string[];
  readonly newErrorCount: number;
}

export interface PatchPreviewRequest {
  readonly title: string;
  readonly uri: string;
  readonly originalText: string;
  readonly proposedText: string;
  readonly verificationBadge?: PatchVerificationBadge;
}

export interface EditorService {
  openSpan(span: SourceSpan1Based | LspRange0Based, opts?: { focus?: boolean; highlight?: boolean }): Promise<void>;
  previewPatchDiff(req: PatchPreviewRequest): Promise<'accepted' | 'rejected'>;
  registerInlayProvider(id: string, provider: (uri: string, range: LspRange0Based) => Promise<InlayHintItem[]>): Dispose;
  registerDecorationLayer(layerId: string, decorations: EditorDecorationSpec[]): Dispose;
  getOpenDocuments(): ReadonlyArray<{ uri: string; languageId: string; version: number; isDirty: boolean }>;
}
```

---

## 3. Contract 3：引擎中立诊断、根因聚合与对象级 Waiver 契约（`ctx.diagnostics` & `ctx.waiver`）

UI 看板（`plugin-chipinsight`）只消费中立的 Provider 接口，支持**单引擎替换**或**多引擎聚合展示**（例如同时查看静态 Lint、CDC 与仿真断言结果）：

```ts
export type DiagSeverity = 'Error' | 'Warning' | 'Info' | 'Hint';

export interface EvaluatedDiagnostic {
  readonly id: string;
  readonly providerId: string;         // 来源插件 ID，引擎中立
  readonly rule_id: string;
  readonly rule_name: string;
  readonly tier: 'L1' | 'L2' | 'L3' | 'L4' | 'Sim';
  readonly severity: DiagSeverity;
  readonly message: string;
  readonly span: SourceSpan1Based;
  readonly hier_path: string;
  readonly signal?: string;
  readonly ast_fingerprint: string;
  readonly cluster_id?: string;        // Graph-RCA 根因聚类 ID
  readonly waived_by?: string | null;
  readonly ref_tags: string[];
  readonly has_quick_fix: boolean;
}

export interface DiagnosticPageQuery {
  readonly providerIds?: string[];
  readonly include_waived?: boolean;
  readonly rule_id?: string;
  readonly hier_prefix?: string;
  readonly cluster_id?: string;
  readonly offset: number;
  readonly limit: number;
}

export interface RootCauseCluster {
  readonly providerId: string;
  readonly cluster_id: string;
  readonly root_diagnostic_id: string;
  readonly summary: string;
  readonly derived_count: number;
  readonly affected_hier_paths: string[];
}

export interface DiagnosticProvider {
  readonly id: string;
  readonly displayName: string;
  runAnalysis?(snapshot: TargetSnapshot): Promise<void>;
  openSettings?(): Promise<void>;
  getProgress?(): { snapshotId: string; running: boolean; message: string } | undefined;
  getDiagnostics(query: DiagnosticPageQuery): Promise<{ total: number; revision: number; items: EvaluatedDiagnostic[] }>;
  getRootCauseClusters?(): Promise<RootCauseCluster[]>;
  exportSarif?(outputPath?: string): Promise<unknown>;
}

/** 通用对象级豁免模型（严禁绑定源码行号；具体落盘格式由各 WaiverProvider 插件自定，如 .vcw.toml 或 .swl） */
export interface WaiverEntry {
  readonly id: string;
  readonly rule_id: string;
  readonly hier_path: string;          // 支持 glob 匹配
  readonly signal?: string;
  readonly ast_fingerprint?: string;
  readonly author: string;
  readonly reason: string;
  readonly ticket?: string;
  readonly expires?: string;
}

export interface WaiverProvider {
  readonly id: string;
  readonly formatLabel: string;        // e.g. ".vcw.toml" | "SpyGlass .swl"
  list(): Promise<{ waivers: WaiverEntry[]; usages: Array<{ waiver_id: string; hit_count: number }> }>;
  add(entry: WaiverEntry): Promise<{ ok: boolean; active_findings: number; waived_findings: number }>;
  remove(id: string): Promise<{ removed: boolean; active_findings: number }>;
  audit(): Promise<{ total_findings: number; waived_findings: number; active_findings: number; stale_waivers: WaiverEntry[] }>;
  promote?(prefix: string, outputPath?: string): Promise<WaiverEntry[]>;
}
```

* **扩展 SARIF 2.1.0 互通规范**：所有支持导出的 `DiagnosticProvider` 遵循标准 SARIF 2.1.0，在 `partialFingerprints` 中携带版本化结构指纹、在 `suppressions` 中携带 Waiver 审计记录、在 `codeFlows[].threadFlows[]` 中编码多点因果路径。

---

### ChipInsight 接入约定

通过外部插件的 `apply(ctx)` 调用 `ctx.diagnostics.registerProvider(provider)`。只读报告适配器实现 `id`、`displayName` 和 `getDiagnostics` 即可。提供方注册和卸载时，内核发送 `analysis/providersChanged`。闭源命令行工具可由适配器通过 `ctx.task` 在 `host-clean` 环境运行，插件负责解析报告和映射规则、严重性及位置，界面无需加载厂商库。

- 分页按稳定顺序返回过滤后的 `total`、`revision` 和 `items`。先应用 `include_waived`、`rule_id`、`hier_prefix` 等过滤条件，再按 `offset` 和 `limit` 切片。即使 `limit` 为零也应返回总数。一次分析的各页使用相同版本。
- 每条结果的 `providerId` 等于注册 ID，`id` 在同一版本和提供方内唯一。使用绝对文件路径和 `createSourceSpan1Based`，行号及 UTF-8 字节列号均从 1 开始。支持豁免、根因簇或逻辑锥时，相应服务使用同一提供方 ID。
- 可选的 `openSettings()` 可调用 `ctx.settings.open(pageId)`，直接选中插件注册的[设置页](./02-plugin-extension-spec.md#plugin-settings)。提供方可实现 `getProgress()` 返回当前进度，并在变化时触发 `analysis/progressChanged`，参数为提供方 ID。ChipInsight 仅显示与当前目标对应的进度。
- 支持执行的插件实现 `runAnalysis(snapshot)`。完成后先校验当前 `snapshotId`，再替换可查询的报告，并发布 `analysis/revisionChanged`，携带 `providerId`、`revision`、`snapshotId`、`activeFindings`、`waivedFindings` 和 `affectedUris`。执行失败或目标已切换时拒绝 Promise，避免发布过期报告。
- 其他工具可调用 `chipinsight.open`、`chipinsight.showFile(path)`、`chipinsight.runAnalysis(providerId)`、`chipinsight.refresh` 和 `chipinsight.jumpToFinding(item)`。例如 `await ctx.command.executeCommand('chipinsight.showFile', path)`。可选联动应先通过 `ctx.command.listCommands()` 检查命令是否可用。

---

## 4. Contract 4：On-Demand Schematic 按需局部原理图契约（`ctx.schematic`）

**核心铁律**：永不向前端传递全芯片门级大图，仅按需请求 **10–150 节点的局部逻辑锥** 或 **模块接口穿透框图**；数据源完全通过中立 `SchematicDataProvider` 插件注册。

```ts
export type SchematicNodeKind =
  | 'module_box'
  | 'port_feedthrough'
  | 'comb_op'
  | 'seq_flop'
  | 'latch'
  | 'blackbox_cell'
  | 'bus_bundle'
  | 'net_tie';

export interface ModuleView {
  readonly expanded: readonly string[];
  readonly focus?: string;
}

export interface SchematicNode {
  readonly groupSize?: number;
  readonly parentGroup?: string;
  readonly moduleName?: string;
  readonly id: string;
  readonly kind: SchematicNodeKind;
  readonly label: string;
  readonly detail?: string;
  readonly hier_path: string;
  readonly span?: SourceSpan1Based;    // 双向锚点: node_id <-> 源码（若命中 ctx.sourcemap 自动解锁跳上游源码）
  readonly highlight?: 'none' | 'root_cause' | 'loop_member' | 'clock_domain' | 'x_source';
  readonly clockDomain?: string;
  readonly resetDomain?: string;
  readonly ports?: Array<{ id: string; name: string; dir: 'in' | 'out' | 'inout'; width: number; role?: 'clk' | 'rst' | 'data' }>;
}

export interface SchematicEdge {
  readonly role?: 'clk' | 'rst';
  readonly bundleSize?: number;
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly signal: string;
  readonly width: number;
  readonly is_loop_edge?: boolean;
  readonly liveValue?: string;         // 波形游标 T 实时反标值，如 "8'hA5" / "1'bx"
}

export interface ConeSubgraph {
  readonly moduleView?: ModuleView;
  readonly moduleName?: string;
  readonly instancePath?: string;
  readonly providerId: string;
  readonly revision: number;
  readonly title?: string;
  readonly diagnostic_id?: string;
  readonly rule_id?: string;
  readonly nodes: SchematicNode[];
  readonly edges: SchematicEdge[];
}

export interface SchematicDataProvider {
  readonly id: string;
  getModuleBlockGraph?(moduleName: string, instancePath?: string, view?: ModuleView): Promise<ConeSubgraph>;      // Stage-A: 模块接口与穿透图
  getConeForDiagnostic?(diagnosticId: string): Promise<ConeSubgraph>;   // Stage-B: 最小故障逻辑锥
  traceFanIn?(anchor: ObjectAnchor, opts: { stopAt: 'seq' | 'port' | 'module'; maxDepth: number }): Promise<ConeSubgraph>;
  traceFanOut?(anchor: ObjectAnchor, opts: { stopAt: 'seq' | 'port' | 'module'; maxDepth: number }): Promise<ConeSubgraph>;
  tracePathBetween?(src: ObjectAnchor, dst: ObjectAnchor): Promise<ConeSubgraph>;
}

export interface SchematicService {
  registerDataProvider(provider: SchematicDataProvider): Dispose;
  renderSubgraph(graph: ConeSubgraph): Promise<void>;
  openConeForDiagnostic(providerId: string, diagnosticId: string): Promise<void>;
  openModuleBlock(moduleName: string, instancePath?: string, view?: ModuleView): Promise<ConeSubgraph | undefined>;
  annotateLiveValues(timePs: bigint, valuesByHierPath: ReadonlyMap<string, string>): void;
}
```

* **模块原理图** 在当前实例内展示端口、逻辑和直接子实例。图的 `moduleName` 与 `instancePath` 分别记录模块定义名和实际实例路径，刷新时沿用。子实例节点的 `moduleName` 指向其模块定义，`hier_path` 用于进入对应实例。连线端点可以用 `节点 ID:引脚 ID` 指定引脚。仅有接口摘要时，显示可确认的端口和穿透关系。
* **分组导航** 通过可选的 `ModuleView` 传递已展开组的 ID 和查找目标。返回的 `focus` 是定位节点的 ID。组使用 `groupSize` 标明成员数，`parentGroup` 指向可收起的上级组，子组 ID 使用父 ID 加 `/` 前缀。视图切换发布 `module-view` 事件，替换当前图并保留未变节点的布局锚点。定位和返回概览时重新布局。聚合边的 `bundleSize` 为已确认的连接数，不参与单线波形标注，折叠组不参与组合环推断。
* **布局与渲染规约**：WebWorker `elkjs`（`elk.layered` 正交布线、`FIXED_ORDER` 端口侧边约束、增量展开锚定既有节点坐标防跳变、宽总线折叠与全局时钟复位贴标打断）+ 高分屏 Canvas2D + `rbush` 空间索引 + `VNC Crisp Mode` 静止 0 重绘。

---

## 5. Contract 5：Waveform Control（WCP）& Value Provider 契约（`ctx.waveform` / `vp-wave`）

波形能力采用 **“控制面复用标准 Surfer WCP + 数据面由纯 Rust `wellen` 补齐”** 的双面契约，并原生服务静态 Formal 反例与动态 `cocotb`/仿真失败定位：

```ts
export interface TraceJumpSpec {
  readonly source: 'formal' | 'simulation' | 'user';
  readonly wavePath: string;           // .fst / .vcd / .ghw / (可选私有侧车 .fsdb)
  readonly focusTimePs: bigint;        // 触发拍 / 断言失败时间戳
  readonly keySignals: ObjectAnchor[];
  readonly scopeMap?: { rtlPrefix: string; wavePrefix: string };
  readonly originSpan?: SourceSpan1Based; // 如 cocotb 断言失败行 test_alu.py:38 或 Formal 属性行
  readonly diagnosticId?: string;
}

export interface WaveformService {
  loadWaveform(path: string, scopeMap?: { rtlPrefix: string; wavePrefix: string }): Promise<void>;
  addSignals(anchors: ObjectAnchor[]): Promise<void>;
  setCursor(timePs: bigint): Promise<void>;
  /** 面向 VEdit 悬浮/行内反标与 Schematic 线网标值的高速批量查值接口 */
  queryValuesAtTime(hierPaths: string[], timePs: bigint): Promise<Record<string, string>>;
  /** 统一供 Formal 验证插件与 cocotb/仿真插件调用：一键加载波形、加关键信号、游标定格并触发原理图反标 */
  openCounterexampleOrFailureTrace(spec: TraceJumpSpec): Promise<void>;
}
```

* **底层数据面与商业 `.fsdb` 隔离槽**：`crates/vp-wave` 内置纯 Rust `wellen` 毫秒级索引 `.vcd/.fst/.ghw`，视口缩放通过 Contract 0 二进制流仅传输像素级 LOD 跳变桶；同时抽象 `WaveformBackend` 子进程扩展协议，允许企业内网通过独立闭源插件接入 Synopsys `NPI / FsdbReader` 读取 `.fsdb`，零许可污染。

---

## 6. Contract 6 & 7：受管任务进程树（`ctx.task`）与 AI-Harness 沙盒校验契约（`ctx.ai`）

### 6.1 受管任务、进程树强杀与产物流水线（预留钩子 4：`ctx.task`）

满足上游生成器（SBT / Mill / Scala-CLI）、下游仿真器（`cocotb` + Verilator / VCS）、以及 LSF/Slurm 外部作业的可靠调度：

```ts
export type TaskState = 'running' | 'exited' | 'failed' | 'cancelled' | 'timed_out';

export interface TaskSpawnSpec {
  readonly taskId?: string;
  readonly label: string;
  readonly ownerPluginId: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly envMode: ExecEnvMode;       // 'host-clean' (VCS/Verilator/SBT/Mill/Python) 或 'platform-bundled'
  readonly extraEnv?: Record<string, string>;
  readonly killProcessGroup: boolean;  // true: 取消/超时时 killpg 清理整棵 JVM/仿真器子进程树
  readonly timeoutSec?: number;
  readonly pipeToTerminal?: boolean;   // 是否将输出流式重定向至内置 Terminal / Task 输出视图
}

export interface TaskCompletion {
  readonly taskId: string;
  readonly state: TaskState;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly outputTruncated: boolean;
}

export interface TaskService {
  spawnTask(spec: TaskSpawnSpec, onChunk?: (chunk: Uint8Array) => void): Promise<{ taskId: string; done: Promise<TaskCompletion> }>;
  cancelTask(taskId: string): Promise<void>;
  listActiveTasks(): ReadonlyArray<{ taskId: string; label: string; ownerPluginId: string }>;
}
```

* **快照溯源（Snapshot Provenance）**：所有异步产物（诊断、逻辑锥、波形映射）均携带 `snapshotId` 与 `revision`，在编辑器存在未保存修改时展示非侵入式漂移提示并自动行号偏移补偿。

### 6.2 AI-Harness、通用沙盒补丁校验与 MCP 自省（`ctx.ai`）

```ts
export interface PatchSandboxVerifier {
  readonly id: string;
  readonly displayName: string;
  readonly languageIds: string[];
  verifyPatch(input: {
    uri: string;
    proposedText: string;
    targetRuleIds?: string[];
  }): Promise<PatchVerificationBadge>;
}

export interface AiHarnessService {
  registerPatchSandboxVerifier(verifier: PatchSandboxVerifier): Dispose;
  verifyCandidatePatch(languageId: string, uri: string, proposedText: string, targetRuleIds?: string[]): Promise<PatchVerificationBadge | undefined>;
}
```

* 任何具备高速局部增量重检能力的分析引擎插件（如 `vp-plugin-vericore`）均可注册为 `PatchSandboxVerifier`。`plugin-ai-fixer`（以及对外暴露的 MCP Server）无需耦合任何特定引擎，即可形成 **“读中立根因簇 + 逻辑锥 $\rightarrow$ 生成补丁 $\rightarrow$ 经注册的沙盒校验器毫秒级验证 $\rightarrow$ 推送带 `PatchVerificationBadge` 的 Diff 审批窗”** 的闭环。

---

## 7. Cordis TypeScript 全局服务与事件声明合并总览（`@vplatform/contracts`）

### 语言包与行内补全扩展

语言插件可注入 `i18n`，调用 `ctx.i18n.registerMessages('zh-CN', { 'menu.file': '文件', 'vcs.history': '历史' })` 注册翻译，并用 `ctx.i18n.setLocale('zh-CN')` 切换。组件通过 `ctx.i18n.t('menu.file', 'File')` 读取文本，监听 `i18n/changed` 更新已挂载的控件。查找顺序为完整语言标签、基础语言、调用方提供的默认文案。第三个参数支持替换 `{count}` 等命名占位符。工作台当前只接入了部分文案。

行内补全插件可注入 `editor`，使用 `ctx.editor.registerInlineCompletionProvider?.(async ({ uri, languageId, prefix, suffix }) => ...)` 返回待插入的字符串或 `undefined`。由 `ctx.editor.triggerInlineCompletion()` 请求当前窗格的补全。语言包和补全提供方都返回释放函数，卸载插件时也会清理。当前微端不加载 FIM 插件。

插件可用 `ctx.editor.getActiveDocument?.()` 读取当前文档，并订阅 `editor/activeDocumentChanged` 跟踪切换和关闭。最后一个标签关闭时事件参数为 `undefined`。

### Git 行历史

`host/vcs.blame` 带 `active_file` 绝对路径和从 1 开始的 `line` 时，宿主从文件所在目录定位 Git 工作树，在独立队列中查询包含该行的最多 32 行。返回数组中每项包含 `line`、`short_hash`、`author`、`time`（Unix 秒）和 `subject`。全零短哈希表示未提交，无法查询时返回 `null`。使用 `root` 和仓库相对路径 `path` 的整文件查询保持原有行为。

### SVN 版本和历史

- `host/vcs.info` 可选 `local_versions: true` 让宿主返回工程目录的 `project_revision` 和可用的 `revision_range`。提供绝对路径 `local_file` 时，`revision` 和 `last_changed_rev` 属于该文件。工作台通过 `vcs/statusChanged.fileRevision` 发布当前文件的路径及两个修订号。
- `host/vcs.log` 的 `active_file` 按文件所在工作副本解析并回传 `working_tree`、`path`。普通 `path` 可限定工程目录。`host/vcs.show` 可返回 `copy_sources`，按仓库路径索引来源路径及修订号。
- `host/vcs.svnCompare` 可传 `file` 对象直接读取文件的两个端点。数字修订沿本地文件历史读取，`repositoryPath` 和 `copyFrom` 指定工程历史记录中的仓库路径。还可用 `BASE`、`HEAD`、`WORKING`、`EMPTY` 及左侧 `PREVIOUS`。仅工作文件端点可写。
- `host/vcs.svnRoots` 有界扫描工作副本。`host/vcs.svnBrowse` 按无凭据 URL 查历史及只读文本。`host/vcs.diff` 的 `paths` 可导出指定文件补丁。宿主使用独立队列处理写操作、历史查询及本地状态读取，响应按 JSON-RPC 请求 ID 匹配。

### 工作台日志和通知

插件可直接使用 `ctx.logger('my-plugin').warn(message)`。要附带源码位置，请在 `plugin.toml` 的 `[services].consume` 或 Cordis 插件的 `inject` 中声明 `activity`，再调用 `ctx.activity.record({ source: 'my-plugin', level: 'error', message, span })`。坐标采用契约 2 的 `SourceSpan1Based`。相对路径在记录时按工程根目录解析。捕获异常可调用 `ctx.activity.failure(source, action, error, span)` 保存堆栈。

`activity/changed` 合并同一轮写入，消费者通过 `ctx.activity.list()` 读取时间正序快照。Output 包含 debug、info、warn、error，铃铛显示后三类，警告和错误计入未读。内存保留最近 1,000 条，工作台在本地存储可用时保存最近约 100 万个序列化字符。Findings 的通知来自状态栏查询的前 500 条诊断，完整诊断仍由 Findings 分页展示。

宿主通过 `host/daemon.stderr` 发送 `{ daemon_id, generation, text }`。每个受管进程每秒最多转发 50 行和一条限流提示，每行最多读取前 4,096 字节。日志只记录调用名称和错误上下文，插件应避免在消息中写入凭据、源文件正文或环境变量值。

```ts
import 'cordis';

declare module 'cordis' {
  interface Context {
    activity: ActivityService;
    transport: HostTransport;            // Contract 0: 双通道零端口物理传输
    daemon: DaemonSupervisorService;     // Contract 0: 通用受管侧车监管器
    layout: LayoutService;               // Dockview 停靠/弹窗布局服务
    settings: SettingsService;           // 插件设置页注册与导航
    command: CommandService;             // 全局命令、快捷键与命令面板 (Ctrl+P)
    workspace: WorkspaceService;         // Contract 1: 工程、Filelist 与多 Target 快照
    lsp: LspRouterService;               // Contract 2: 多语言 LSP 路由器
    sourcemap: SourceMapService;         // Contract 2: 生成产物 <-> 上游源码跨层映射
    hierarchy: HierarchyService;         // Contract 2: 引擎中立层级与当前实例上下文
    editor: EditorService;               // Contract 2: 零特权抽象编辑器服务
    diagnostics: DiagnosticService;      // Contract 3: 引擎中立诊断/RCA/SARIF 聚合注册表
    waiver: WaiverService;               // Contract 3: 引擎中立对象级 Waiver 注册表
    schematic: SchematicService;         // Contract 4: 按需局部原理图与数据源注册表
    waveform: WaveformService;           // Contract 5: WCP 控制 + wellen 查值与反例定位
    task: TaskService;                   // Contract 6: 双环境受管任务与进程树调度
    ai: AiHarnessService;                // Contract 7: 工具自省与通用沙盒补丁校验
  }

  interface Events {
    'activity/changed'(): void;
    'settings/pagesChanged'(): void;
    'settings/open'(id?: string, focus?: string): void;
    'workspace/snapshotChanged'(snapshot: TargetSnapshot): void;
    'analysis/revisionChanged'(ev: {
      providerId: string;
      revision: number;
      snapshotId: string;
      activeFindings: number;
      waivedFindings: number;
      affectedUris: string[];
    }): void;
    'hierarchy/activeInstanceChanged'(ctx: ActiveInstanceContext): void;
    'editor/bufferDirty'(ev: { uri: string; languageId: string; version: number; isDirty: boolean }): void;
    'waveform/cursorChanged'(ev: { timePs: bigint; timescale: string }): void;
    'task/artifactProduced'(ev: {
      taskId: string;
      ownerPluginId: string;
      kind: 'rtl-generated' | 'waveform-dumped' | 'test-report' | 'sarif-exported';
      paths: string[];
      metadata?: Record<string, unknown>;
    }): void;
  }
}
```
