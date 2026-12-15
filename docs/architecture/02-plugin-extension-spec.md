# VPlatform 插件扩展公约与外部插件开发规范（Plugin Extension Spec v1.0）

> **文档状态**：Plugin Convention Baseline（v1.0）  
> **关联文档**：[总体系统架构蓝图](./00-system-blueprint.md) | [核心契约与协议规范](./01-contracts-and-protocols.md) | [实施路线图与门禁规范](./03-roadmap-and-migration-plan.md)  
> **核心铁律**：**一切 EDA 能力与引擎皆为平等插件（Zero Privileged Tools）**。无论是默认随包的 `CI-VeriCore` 适配层，还是未来独立仓库分发的 SpinalHDL/Chisel、Python/cocotb、SpyGlass、Verilator、私有 `.fsdb` 读取器或 LSF 投递插件，都必须且只需遵循本公约即可零摩擦挂载、热卸载与互换。

---

## 1. 插件分类与准入公约

VPlatform 的所有插件无论物理位置在母仓还是外部独立仓库，在运行时都遵循**同一套声明、加载与通信协议**：

| 维度 | 内置核心插件（Ring 1，随基础包分发） | 独立外部扩展插件（Ring 2，独立仓库分发） |
| :--- | :--- | :--- |
| **典型例子** | `plugin-workspace`、`plugin-vedit`、`plugin-chipinsight`、`plugin-schematic`、`plugin-waveform`、`plugin-vcs`、`plugin-search`、`plugin-terminal`、`plugin-ai-fixer`、`vp-plugin-vericore` | **`vp-ext-scala-hdl`**（SpinalHDL / Chisel）、**`vp-ext-cocotb`**（Python `cocotb 2.0`）、`vp-ext-spyglass`、`vp-ext-verilator`、`vp-ext-fsdb`、`vp-ext-lsf` |
| **依赖边界** | 仅允许依赖 `cordis` 与 `@vplatform/contracts`；**零内核特权** | 完全同左；独立编译为单文件 ESM（`web/index.mjs`） |
| **原生工具运行方式** | 通过 `plugin.toml` 的 `[[daemons]]` 或 `ctx.task` 委托 `vplatform-host` 监管 | 完全同左；自带现代 C++/Rust 小工具可声明 `env_mode = "platform-bundled"` 直接白嫖母平台高版本 `glibc` 运行时 |
| **发版耦合度** | 随 VPlatform 主版本打包，但仍可按 Profile 禁用或被同契约外部插件替换 | 完全独立发版，无需重新编译 VPlatform，扔进插件目录即生效 |

---

## 2. 离线插件包目录规范与 `plugin.toml` 清单契约

面向芯片企业离线内网与共享 NFS 环境，一个标准插件分发包（解压目录或 `.vpext` 压缩包，本质为 `.tar.zst` / `.zip`）采用如下极简目录结构：

```text
<plugin-id>/                         # 目录名须与 plugin.toml 中 [plugin].id 一致
├── plugin.toml                      # 必需：插件元数据、激活条件、声明式守护进程与扩展点清单
├── LICENSE                          # 必需：该插件自身的独立许可声明
├── web/
│   ├── index.mjs                    # 必需：预编译的标准 ESM 模块（external 掉 'cordis' 与 '@vplatform/contracts'）
│   └── assets/                      # 可选：图标、CSS 或 Worker 脚本（通过 app://plugins/<id>/assets/... 加载）
├── bin/                             # 可选：插件自带的现代原生可执行文件（如 vericore-cli、ruff、SourceMap 扫描器）
├── lib/                             # 可选：插件私有额外动态库（叠加在平台 runtime/lib 之后）
└── runtime-pack/                    # 可选：离线工具扩展包槽（如 cocotb wheels / mill 脚本）
```

### 2.1 `plugin.toml` 标准清单 Schema

`engines.vplatform` 使用 Cargo SemVer 范围语法，多条比较条件用逗号分隔，例如 `>=0.1.0, <1.0.0`。当宿主版本为 `X.Y.Z-rc.N` 且范围只含稳定版比较条件时，按 `X.Y.Z` 判定兼容性，范围的上下界仍然生效。显式含预发布比较条件的范围，以及其他预发布宿主版本，按 Cargo SemVer 的预发布规则判定。

```toml
schema_version = 1

[plugin]
id = "vp-ext-example"                # 全局唯一小写连字符 ID（正则 ^[a-z0-9][a-z0-9-]{1,48}$）
name = "Example EDA Plugin"
version = "0.1.0"
license = "MIT"
description = "Concise human-readable description"
kind = "external"                    # "builtin" | "bundled" | "external"

[engines]
vplatform = ">=0.1.0, <1.0.0"         # SemVer 兼容范围；不兼容时跳过加载并在状态面板清晰提示

[activation]
# 惰性激活事件列表；满足任意一条时才加载前端 ESM 与拉起受管进程，避免未用插件白占内存
events = [
  "onLanguage:systemverilog",        # 打开指定 languageId 文档时激活
  "onWorkspaceContains:build.sbt",   # 工程根（有界深度 <=3）命中文件特征时激活
  "onCommand:example.run",           # 用户手动触发命令时激活
  "onProfile:rtl-dev",               # 当前 Profile 显式启用时激活
]

[web]
entry = "web/index.mjs"              # 导出默认 Cordis 插件函数: export default function apply(ctx: Context, cfg: Config)
export_name = "default"              # 可选，默认 "default"

# 可选：声明由 vplatform-host 统一监管的原生守护进程（0 TCP 端口）
[[daemons]]
id = "main"                          # 实际 daemonId 自动加前缀: "<plugin.id>:<daemon.id>"
command = "bin/example-daemon"       # 相对插件目录路径，或 "PATH:<name>" 按统一解析序发现
args = ["--socket", "${VP_SOCKET}"]  # ${VP_SOCKET} 由宿主自动替换为 0700 私有 /tmp/vplatform-$UID/...sock
env_mode = "platform-bundled"        # "platform-bundled" (走平台高版本 ld-linux) | "host-clean" (还原宿主环境)
transport = "unix-socket"            # "unix-socket" | "stdio"
framing = "jsonrpc-content-length"   # "jsonrpc-content-length" | "ndjson" | "raw-binary"
multiplexed = true                   # 多个消费方共享唯一持久连接
lazy_start = true                    # true: 首次请求时才拉起
max_memory_mb = 4096                 # 可选资源上限
restart_policy = "on-crash"          # "never" | "on-crash"

# 可选：声明随附/外部可选工具，自动接入统一 toolchainStatus 汇报（缺失优雅降级，不视为致命错误）
[[tools]]
name = "formatter"
env_var = "EXAMPLE_FORMATTER"
bundled_relpath = "bin/example-fmt"
env_mode = "platform-bundled"
optional = true

[contributes]
languages = [
  { id = "scala", extensions = [".scala", ".sc"] },
]
commands = [
  { id = "example.run", title = "Example: Run Action", category = "Example" },
]
```

---

## 3. 零端口离线发现、加载与故障隔离机制

### 3.1 多级离线插件发现优先级（天然适配芯片团队共享 NFS 盘）

`vplatform-host` 在启动时按以下**递增覆盖优先级**扫描插件目录（高优先级同 `id` 插件可覆盖低优先级版本，且**绝不发起任何外网请求**）：

1. **`$VP_ROOT/plugins/`**（随微端包内置/附带的默认插件，如 `vp-plugin-vericore`）；
2. **`$VPLATFORM_PLUGIN_PATH`**（支持冒号分隔多目录，例如公司只读共享 NFS 盘 `/proj/eda_tools/vplatform/plugins/`——**团队管理员放一份插件包，全组所有 VNC 工程师下次打开即自动获得新能力，零安装零配置**）；
3. **`$XDG_DATA_HOME/vplatform/plugins/` 或 `~/.vplatform/plugins/`**（工程师个人调试与覆盖目录）；
4. **工程级显式声明**（`vplatform.toml` 中允许禁用或锁定特定插件版本）。

### 3.2 零端口前端 ESM 动态挂载流程

```mermaid
sequenceDiagram
    participant Host as vplatform-host (PluginLoader)
    participant Shell as Micro-Client (app:// 协议层)
    participant Kernel as Cordis 微内核 (Renderer)
    participant Ext as 外部插件 (web/index.mjs)

    Host->>Host: 扫描 plugin.toml (校验 schema_version 与 engines 兼容性)
    Host-->>Kernel: 下发已发现插件注册表 (PluginManifest[])
    Kernel->>Kernel: 监听激活条件 (onLanguage / onWorkspaceContains / onCommand)
    Note over Kernel: 命中激活条件（如打开 *.scala 或 test_*.py）
    Kernel->>Shell: import("app://plugins/vp-ext-cocotb/web/index.mjs")
    Shell->>Shell: 校验路径合法性（防 ../ 越界），只读返回字节流 (0 HTTP 端口)
    Shell-->>Kernel: ESM 模块（经页面 <script type="importmap"> 绑定宿主 cordis 单例）
    Kernel->>Ext: ctx.plugin(extModule, userConfig) 建立独立 Fiber
    Ext->>Kernel: 注册 ctx.lsp / ctx.task / ctx.sourcemap / Dockview 面板（全绑在 ctx.effect）
```

### 3.3 故障隔离与优雅降级铁律

* **单插件崩溃绝不拖垮工作台**：前端 `ctx.plugin()` 捕获插件初始化异常；后端 `DaemonSupervisor` 捕获子进程 `EPIPE`、非零退出或 OOM，仅将该插件状态置为 `degraded` 并在状态栏显示一行可点击排障原因，其余插件（编辑器、文件树、终端、VCS）丝毫不受影响。
* **完整逆序卸载**：用户禁用或热卸载某插件时，`fiber.dispose()` 按 LIFO 逆序自动移除它注册的所有 `LspServerRegistration`、`DiagnosticProvider`、`WaiverProvider`、`SourceMapProvider`、Dockview 面板、菜单命令，并通知 `vplatform-host` 优雅停止其关联的 `[[daemons]]` 与活跃任务树。

<a id="plugin-settings"></a>

### 3.4 插件设置页

插件在 `plugin.toml` 的 `[services].consume` 和组件的 `inject` 中声明 `settings`。在激活时注册页面，用带插件前缀的唯一 ID 区分同一插件的多个页面。工作台负责窗口和导航，插件负责在给定容器内绘制表单、校验和保存。

```ts
import type { Context } from 'cordis';

export default {
  name: 'vp-ext-demo',
  inject: ['settings'],
  apply(ctx: Context) {
    ctx.settings.registerPage({
      id: 'vp-ext-demo.display',
      title: 'Demo · Display',
      mount(host, page) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = localStorage.getItem('demo.compact') === 'true';
        input.onchange = () => localStorage.setItem('demo.compact', String(input.checked));
        const label = document.createElement('label');
        label.append(input, ' Compact view');
        host.append(label);
        if (page.focus === 'compact') input.focus();
      },
    });
  },
};
```

- 调用 `ctx.settings.open('vp-ext-demo.display', 'compact')` 可从命令或工具栏直接定位页面和字段。省略参数会打开上次选择的页面。命令 `workbench.pluginSettings` 也接受页面 ID。
- `ctx.settings.listPages()` 列出当前已注册页面。重复 ID 会报错。插件卸载时 Cordis 自动撤销注册，也可调用 `registerPage` 返回的函数提前撤销。
- 工作台只挂载当前页。`mount` 支持异步加载，可返回释放资源的函数。切页、关闭和卸载都会触发 `page.signal` 中止，异步加载后应检查 `page.signal.aborted`。加载异常在当前页提示，可重试。
- 表单可设置 `page.canLeave = () => !dirty || window.confirm('Discard edits?')` 处理切页和关闭，保存成功后用 `page.close()` 直接关闭。已失效的页面无法关闭新页面。

---

## 4. 三大标杆插件接入样板（Reference Integration Blueprints）

以下三份样板验证同一套公约如何同时无缝承载 **核心分析引擎（`CI-VeriCore`）**、**上游硬件生成器（SpinalHDL/Chisel）** 与 **下游自测验证框架（Python `cocotb`）**，且母平台内核无需为其中任何一个开后门。

---

### 样板 A：分析与语言引擎插件 — `vp-plugin-vericore`（`CI-VeriCore` 标准插件化接入）

`CI-VeriCore` 不再被写死在平台骨架中，而是作为默认随包分发的**标准引擎插件**接入：

#### 1. 清单声明（`plugins/vp-plugin-vericore/plugin.toml`）
```toml
schema_version = 1

[plugin]
id = "vp-plugin-vericore"
name = "CI-VeriCore RTL Engine"
version = "0.1.0"
license = "MIT"                      # 适配层代码 MIT；bin/vericore-cli 以独立 LGPL-2.1 OS 进程隔离运行
kind = "bundled"

[engines]
vplatform = ">=0.1.0, <1.0.0"

[activation]
events = ["onLanguage:systemverilog", "onLanguage:verilog", "onProfile:rtl-dev", "onProfile:lint-signoff"]

[web]
entry = "web/index.mjs"

[[daemons]]
id = "daemon"
command = "bin/vericore-cli"
args = ["daemon", "--socket", "${VP_SOCKET}"]
env_mode = "platform-bundled"        # 直接享用 VPlatform 高版本 glibc/libstdc++ 运行时闭包
transport = "unix-socket"
framing = "jsonrpc-content-length"
multiplexed = true                   # 全工作台共享唯一热内存 VeriCoreDb 连接
lazy_start = true
restart_policy = "on-crash"
```

#### 2. 适配逻辑（仅消费与实现 `@vplatform/contracts` 公开接口）
1. **启动与能力握手**：调用 `ctx.daemon.ensureStarted('vp-plugin-vericore:daemon')`，发送标准 LSP `initialize`，读取返回的 `capabilities.experimental.vericoreExtensions` 清单。
2. **订阅工程快照**：监听 `'workspace/snapshotChanged'`，将中立 `TargetSnapshot` 映射为 `vericore/workspace/configure` + `vericore/workspace/buildIndex`。
3. **注册标准 Provider（全部包裹在 `ctx.effect` 自动回收）**：
   * `ctx.lsp.registerLanguageServer({ id: 'vericore-sv', languageIds: ['systemverilog', 'verilog'], daemon })`；
   * `ctx.hierarchy.registerProvider(...)` $\rightarrow$ 桥接 `vericore/hierarchy/getTree`（及 M2 `resolveSymbol`）；
   * `ctx.diagnostics.registerProvider(...)` $\rightarrow$ 桥接 `vericore/analysis/getDiagnostics`、`exportSarif` 及 M2 `getRootCauseClusters`；
   * `ctx.waiver.registerProvider(...)` $\rightarrow$ 桥接 `.vcw.toml` 的 `vericore/waiver/list|add|remove|audit|promote`，变更完成后向总线发射中立事件 `'analysis/revisionChanged'` 驱动全窗刷新；
   * `ctx.schematic.registerDataProvider(...)` $\rightarrow$ M1 用 `getTree + getIlmSummary` 实现 Stage-A `getModuleBlockGraph`，检测到 M2 `getConeOfInfluence` 能力后自动解锁 Stage-B 故障逻辑锥；
   * `ctx.ai.registerPatchSandboxVerifier(...)` $\rightarrow$ 借助单模块亚毫秒沙盒提供中立 `PatchVerificationBadge`；
   * M3 检测到 `vericore/analysis/runFormal` 后，反例产出直接调用 `ctx.waveform.openCounterexampleOrFailureTrace(...)`。
4. **完全可替换证明**：禁用 `vp-plugin-vericore` 并放入 `vp-ext-slang-server` 或 `vp-ext-spyglass` 插件后，`plugin-vedit`、`plugin-chipinsight`、`plugin-schematic` 与 `plugin-ai-fixer` 零代码修改即可无缝切换。

---

### 样板 B：独立上游硬件生成插件 — `vp-ext-scala-hdl`（SpinalHDL / Chisel）

定位为**独立仓库分发的 Out-of-Tree 插件**，聚焦“系统集成离线生成 RTL + 生成源码双向回跳”，绝不将 VPlatform 拖入重型通用 JVM IDE 泥潭：

#### 1. 清单声明（`vp-ext-scala-hdl/plugin.toml`）
```toml
schema_version = 1

[plugin]
id = "vp-ext-scala-hdl"
name = "Scala HDL Generator Bridge (SpinalHDL / Chisel)"
version = "0.1.0"
license = "MIT"
kind = "external"

[engines]
vplatform = ">=0.1.0, <1.0.0"

[activation]
events = [
  "onLanguage:scala",
  "onWorkspaceContains:build.sbt",
  "onWorkspaceContains:build.sc",
  "onWorkspaceContains:build.mill",
  "onWorkspaceContains:project.scala",
]

[web]
entry = "web/index.mjs"

[contributes]
languages = [{ id = "scala", extensions = [".scala", ".sc"] }]
commands = [
  { id = "scalaHdl.generateRtl", title = "Scala HDL: Generate Verilog (Offline)", category = "Scala HDL" },
  { id = "scalaHdl.jumpToUpstream", title = "Scala HDL: Jump to Upstream Scala Source", category = "Scala HDL" },
]
```

#### 2. 核心实现机制（零内核改造，全走公开契约）
1. **有界工程形态识别**：沿用经实战验证的有界扫描（深度 $\le 3$，跳过 `.git/target/.bsp/.metals`），识别 **`build.sbt`（SBT）**、**`build.sc` / `build.mill`（Mill — Chisel/RocketChip 主流）** 与 **`project.scala`（Scala-CLI）**。
2. **离线一键生成（复用 `ctx.task`）**：
   * 通过 `ctx.task.spawnTask({ envMode: 'host-clean', killProcessGroup: true, pipeToTerminal: true, extraEnv: { COURSIER_MODE: 'offline' }, ... })` 执行 `-Dsbt.offline=true run`、`mill --offline` 或 `scala-cli run --offline --server=false`；
   * 退出码为 0 且产出目标 `.sv / .f` 时，发射 `'task/artifactProduced'` 并调用 **`ctx.workspace.reload()`**，自动触发下游分析插件对新生成的 RTL 做增量 Lint 签核！
3. **跨层 `SourceMap` 杀手级联动（复用 `ctx.sourcemap`）**：
   * 注册 `SourceMapProvider`，毫秒级索引生成 `.sv/.v` 文件中的源码定位注释：
     * Chisel / FIRRTL / `firtool`：`// @\[([^\s\]]+)\s+(\d+):(\d+)\]`（支持多级调用栈）；
     * SpinalHDL（`genLineComments = true`）：`// @\s+([^\s]+)\s+l(\d+)`。
   * 当用户在 `ChipInsight` 点击一条生成 Verilog 的组合环违例，或在 `Schematic` 双击一个逻辑门时，平台自动通过 `ctx.sourcemap.resolveUpstream(...)` 弹出 **`Jump to MyCrossbar.scala:142`**，并将下游硬件违例直接投影到 `.scala` 编辑器行边装饰层（`ctx.editor.registerDecorationLayer`）。
4. **两级 LSP 优雅降级**：
   * **L0（默认零 JVM 内存）**：Monaco Scala 高亮 + 离线生成 + 双向 SourceMap；
   * **L1（可选）**：仅当检测到本地已配置 `metals` 与离线缓存时，按需通过 `ctx.lsp.registerLanguageServer({ id: 'scala-metals', languageIds: ['scala'], ... })` 接入完整类型补全。

---

### 样板 C：独立下游验证插件 — `vp-ext-cocotb`（Python `cocotb 2.0` 设计自测）

定位为**独立仓库分发的 Out-of-Tree 插件**，专为 IC 设计工程师提供“免写 Makefile、一键自测、挂了直接弹波形原理图”的轻量验证体验：

#### 1. 清单声明（`vp-ext-cocotb/plugin.toml`）
```toml
schema_version = 1

[plugin]
id = "vp-ext-cocotb"
name = "Python cocotb Verification Runner"
version = "0.1.0"
license = "MIT"
kind = "external"

[engines]
vplatform = ">=0.1.0, <1.0.0"

[activation]
events = [
  "onLanguage:python",
  "onWorkspaceContains:test_*.py",
  "onWorkspaceContains:pytest.ini",
]

[web]
entry = "web/index.mjs"

# 纯 Rust 单文件 ruff server 直接跑在平台高版本 glibc 闭包里，零配置秒出 Python 诊断与格式化
[[daemons]]
id = "ruff-lsp"
command = "bin/ruff"
args = ["server"]
env_mode = "platform-bundled"
transport = "stdio"
framing = "jsonrpc-content-length"
multiplexed = true
lazy_start = true

[contributes]
languages = [{ id = "python", extensions = [".py", ".pyi"] }]
commands = [
  { id = "cocotb.runTest", title = "cocotb: Run Current Test", category = "cocotb" },
  { id = "cocotb.openLastWave", title = "cocotb: Open Last Simulation Waveform", category = "cocotb" },
]
```

#### 2. 核心实现机制（双环境隔离与波形反标完美示范）
1. **双环境精准切分**：
   * **静态编辑体验（`PlatformBundledEnv`）**：自带极速纯 Rust 单二进制 `ruff server`（外加可选 `basedpyright-langserver` 挂载 `cocotb` `.pyi` 类型桩让 `dut.`、`RisingEdge`、`Clock` 有完整补全），通过 `ctx.lsp.registerLanguageServer({ languageIds: ['python'], ... })` 零配置接入 `VEdit`；
   * **仿真运行进程（`HostCleanEnv`）**：因为 `cocotb` 通过 VPI 将 `libcocotbvpi.so` + `libpython3.so` 动态载入仿真器进程（`simv` / `Vtop` / `xmsim`）内部，因此仿真任务必须经 `ctx.task.spawnTask({ envMode: 'host-clean', killProcessGroup: true, ... })` 在纯净宿主环境下调用与仿真器 ABI 匹配的用户 Python venv / Conda 及宿主 `verilator` / `vcs` / `xrun`，**绝不混入平台私有 `glibc`**。
2. **免写 Makefile 复用契约 1**：
   * 读取 `ctx.workspace.getActiveSnapshot()` 的 `sourceFiles`、`includeDirs`、`defines`、`topModule` 与 `verification` 槽位，自动生成临时的 `cocotb_tools.runner` 驱动脚本（Verilator 自动注入 `--trace --trace-fst --trace-structs`；VCS 自动注入 `-debug_access+all`），并在每个 `@cocotb.test()` 函数上方通过 `ctx.editor.registerInlayProvider` / CodeLens 提供一键 `▶ Run cocotb` 按钮。
3. **测试失败一键联动波形与原理图（复用契约 4 & 5）**：
   * 捕获结构化测试报告（JUnit XML / runner 输出），解析失败断言堆栈（如 `test_alu.py:38`）、失败仿真时间戳（如 `1450000 ps`）与 `sim_build/dump.fst`（或 `.vcd/.fsdb`）路径；
   * 自动调用 **`ctx.waveform.openCounterexampleOrFailureTrace(...)`** 加载波形并将游标拍在失败时刻，同时联动 `ctx.schematic.annotateLiveValues(...)` 与 `VEdit` 反标该拍的 RTL 信号值，完成“改 RTL $\rightarrow$ 毫秒 Lint $\rightarrow$ 点 `▶ Run cocotb` $\rightarrow$ 秒定位失败波形与逻辑锥”的闭环体验。
