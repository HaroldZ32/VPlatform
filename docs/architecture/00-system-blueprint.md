# VPlatform 总体系统架构蓝图（System Architecture Blueprint v1.1）

> **文档状态**：Architecture Baseline（v1.1 — 引擎中立与插件扩展定稿版）  
> **关联文档**：[核心契约与协议规范](./01-contracts-and-protocols.md) | [插件扩展公约与外部插件规范](./02-plugin-extension-spec.md) | [实施路线图、老 VEdit 提纯与门禁规范](./03-roadmap-and-migration-plan.md)  
> **许可协议**：MIT（详见根目录 [LICENSE](../../LICENSE)）

---

## 1. 平台定位与核心设计哲学

**VPlatform** 是一个面向数字 IC / FPGA 研发、验证与静态签核的**微内核统一插件工作台（Micro-Kernel EDA Plugin Platform）**。其核心构想源自 **Cordis / DeepSeek Harness** 的 **“万物皆插件（Everything is a Plugin）”** 与 **时空可组合（Spatiotemporal Composability）** 范式：

* **微内核零业务逻辑，零特权工具（Zero Privileged Tools）**：工作台内核仅承担四项原语——插件生命周期与依赖注入（Mount / Unmount / HMR）、多屏停靠布局（Docking）、类型安全事件总线与命令系统、以及分层配置管理。不仅 UI 面板（编辑器、违例看板、原理图画布、波形、版本控制、终端、AI 修复代理）是零特权插件，**所有底层计算与语言引擎（包括 `CI-VeriCore`、SpinalHDL/Chisel、Python/cocotb、Verilator、SpyGlass、商业 `.fsdb` 适配器等）也全部严格以平等插件身份通过公开公约接入，绝不将其作为特权工具写死在宿主框架中**。
* **可逆副作用与零泄漏卸载（Cordis Fiber）**：所有插件在 `Context` 中注册的事件监听、面板视图、编辑器装饰器、快捷键、语言服务与受管侧车都绑定在插件 Fiber 的 `ctx.effect()` 栈上。卸载、替换引擎或热重载时，框架按 LIFO 逆序自动回收全部副作用，杜绝传统桌面 IDE 的僵尸监听器与状态泄漏。
* **声明式依赖拓扑与能力自省（`inject`）**：UI 消费插件仅依赖 `@vplatform/contracts` 中定义的**引擎中立抽象服务**（如 `ctx.lsp`、`ctx.diagnostics`、`ctx.waiver`、`ctx.schematic`、`ctx.sourcemap`），完全不感知底层由哪一款 EDA 引擎提供数据。替换、升级或并存多套引擎时，UI 面板代码零改动。
* **Profile 与 Bundle 分层装配**：同一套微内核与插件体系通过声明式 Profile 组合出不同工作台形态：
  * `profile: rtl-dev`：日常 RTL 编码与即时 Lint（Workspace + VEdit + 默认 SV 引擎插件 + Search + VCS + Terminal）；
  * `profile: lint-signoff`：签核审查与 Waiver 治理（ChipInsight + Schematic + VEdit + AI Fixer）；
  * `profile: sim-debug`：波形与网表联合调试（Waveform + Schematic + VEdit + Hierarchy）；
  * `profile: headless-host`：无头服务器常驻模式（仅运行 Rust 宿主与受管插件侧车，供未来远程客户端接入）。

### 双平面分离原则

大型 SoC 工程常包含数千万门级实例、数十万条静态违例与数十 GB 波形文件，不能放入浏览器 V8 堆内存，也不可在单线程 UI 中阻塞计算。VPlatform 在架构上严格切分为两个平面：

1. **UI 控制与编排平面（TypeScript：`Cordis` + `Dockview`）**：运行在自包含渲染微端内，负责轻量级视图渲染、虚拟列表分页、布局持久化、多显示器弹窗（Popout）以及插件间事件协同。
2. **宿主与数据计算平面（纯 Rust：`vplatform-host` + 通用受管 Sidecar 监管器）**：负责通用插件清单发现、双环境进程监管（`DaemonSupervisor` / `TaskRunner`）、文件系统、`.f` 工程解析、Git/SVN 版本控制、全工程 RE2 搜索与波形底层按需查值（`wellen`），以完全引擎中立的 OS 进程边界托管任意内置或外部计算侧车。

---

## 2. 双环插件生态、仓库边界与许可证物理隔离

为平衡“核心主流程高频协同”与“外围方法学轻盈扩展”，VPlatform 采用 **“双环插件生态（Two-Ring Plugin Ecosystem）”**：

### 2.1 双环插件分层定位

| 生态环层 | 代表插件 | 物理位置与分发形态 | 核心边界原则 |
| :--- | :--- | :--- | :--- |
| **第一环：内置核心插件（Built-in Core Plugins）** | `plugin-workspace`、`plugin-vedit`、`plugin-chipinsight`、`plugin-schematic`、`plugin-waveform`、`plugin-vcs`、`plugin-search`、`plugin-terminal`、`plugin-ai-fixer`、以及默认随包分析引擎适配插件 **`vp-plugin-vericore`** | 留在 `VPlatform` 母工程 Monorepo（`packages/`），随微端基础包（~120MB）一体发版 | 面向 100% 前端 IC 工程师的必用核心闭环；**架构上零内核特权**，通过公开 `plugin.toml` 与 `@vplatform/contracts` 挂载，任何内置插件（含 `vp-plugin-vericore`）均可按 Profile 卸载或热替换 |
| **第二环：独立外部扩展插件（Out-of-Tree Plugins）** | **`vp-ext-scala-hdl`**（SpinalHDL / Chisel 上游生成 + SourceMap）、**`vp-ext-cocotb`**（Python `cocotb 2.0` 设计自测）、以及未来的 `vp-ext-spyglass`、`vp-ext-verilator`、`vp-ext-fsdb`、`vp-ext-lsf` 等 | **独立 Git 仓库维护**，打包为离线目录或 `.vpext` 投递至 `~/.vplatform/plugins/` 或团队共享只读 NFS 目录 `$VPLATFORM_PLUGIN_PATH` | 按项目方法学选装；物理隔离庞大的 JVM/Python/仿真器依赖与 CI 体积；倒逼母平台持续守住真正的外部插件 SDK 边界 |

### 2.2 仓库与许可红线

| 仓库 / 组件 | 许可协议 | 核心职责 | 交互与隔离红线 |
| :--- | :---: | :--- | :--- |
| **`VPlatform`（本仓）** | **MIT** | 引擎中立微内核、纯 Rust 通用宿主监管器、高版本 Linux 私有运行时闭包、外部插件加载器与内置核心插件 | 严禁以 Cargo 依赖静态/动态链接 LGPL 或 GPL 组件；母工程内核与宿主严禁硬编码特定外部计算引擎 |
| **`CI-VeriCore`（独立引擎仓）** | **LGPL-2.1-only** | 独立无头增量 RTL 编译、原生 LSP 3.17、Lint 规则、`.vcw.toml` Waiver、Graph-RCA、逻辑锥与 Auto-Formal 引擎 | 仅作为默认推荐的 **分析引擎插件 (`vp-plugin-vericore`)** 通过标准 `[[daemons]]` OS 进程边界（Unix Domain Socket / JSON-RPC）挂载；零许可传染、可随时替换或与其他引擎并存 |
| **可选外部工具与扩展包** | 各自原许可（MIT / Apache-2.0 / BSD / MPL / GPL） | Formatter（`verible`/`slang-format`）、Formal（`yosys-slang`/`rIC3`/`Bitwuzla`）、`surfer`、`ruff`、`metals`、以及可选 `ghdl`/`gtkwave` 或私有 `.fsdb` 读取器 | 一律以**可选外部子进程接口**隔离调用；严禁静态链接 GPL 代码；工具缺失视为正常降级而非错误 |
| **早期 `VEdit`（已冻结归档）** | **MIT** | 早期 Qt6/KF6/KTextEditor + 旧 GTK3 单体编辑器试验仓 | 仅作历史参考归档；将其 4 个无 GUI 依赖、无 `unsafe` 的纯 Rust 资产提纯收编至本仓 `crates/` |

### 老 `VEdit` 资产处置矩阵

| 老 `VEdit` 模块 | 处置策略 | 工程依据 |
| :--- | :---: | :--- |
| `crates/vd-config` | **提纯收编 → `crates/vp-workspace`** | 具备工业级 `.f` 解析（`$VAR`/`${}`/`$()`/`$$`/`~/`、工程变量表 > 环境变量、缺失变量收集、16 层嵌套环检测、配置溯源与密钥脱敏），补齐 `-F` 相对路径与多 Target/Generator/Verification 槽位后成为契约 1 核心引擎 |
| `crates/vd-vcs` | **提纯收编 → `crates/vp-vcs`** | 已完整实现异步 **Git + Subversion (SVN)** 双后端、读写分离白名单安全闸门、危险操作二次确认与环境变量无落盘凭据 |
| `crates/vd-search` | **提纯收编 → `crates/vp-search`** | 纯 Rust RE2 线性复杂度工程级搜索与落盘前校验替换引擎 |
| `crates/vd-fim` | **提纯收编 → `crates/vp-fim`** | 纯 `rustls`（零 OpenSSL 依赖）内网 FIM 行内补全客户端 |
| `src/*` (Qt6/KF6/KTextEditor)、`crates/vd-ffi` | **彻底退役** | 消除 Qt 宏污染 C ABI 头文件、`SIGPIPE` 丢失、C 指针 `poll/free` 轮询胶水，以及 KTextEditor 内部黑盒限制 |
| `crates/vd-deeplint`、`crates/vd-lsp`、`vd-app` | **彻底退役** | 全面交由标准 LSP / 分析引擎插件（默认 `vp-plugin-vericore`）接管，彻底告别冷启动 `slang --ast-json` 序列化瓶颈与双引擎去重开销 |

---

## 3. 自包含微端（Micro-Client）与全链路“真·零端口”拓扑

企业芯片研发服务器普遍存在三大硬约束：**① 短期仅允许 VNC 访问（暂不开放 SSH 端口转发）；② 多人共用同一台物理服务器（开 TCP 端口易争抢或引发跨用户越权风险）；③ 无 root、无外网、常禁用 FUSE 且系统停留在 CentOS 7.9（`glibc 2.17` / `kernel 3.10`）**。

VPlatform 采用 **自包含纯渲染微端（Micro-Client）+ 引擎中立纯 Rust 宿主 + 匿名管道/Unix Socket** 的全链路零端口架构，同时支持离线加载内置与外部独立插件：

```mermaid
flowchart TD
    subgraph UI["自包含微端窗口壳 (shells/micro-client: 薄 Electron 纯渲染壳, 0 Node 业务)"]
        AppProto["零端口内存/只读协议: app://workbench/ 与 app://plugins/<id>/"]
        ImportMap["ESM importmap 单例共享 (cordis + @vplatform/contracts)"]
        Cordis["Cordis 微内核 + Dockview 多屏布局 (支持原生 Popout 浮窗)"]
        Builtins["内置核心插件: Workspace | VEdit | ChipInsight | Schematic | Waveform | VCS | Terminal | AI"]
        ExtPlugins["平等引擎与外部独立插件: vp-plugin-vericore | vp-ext-scala-hdl | vp-ext-cocotb | ..."]
        AppProto --> ImportMap --> Cordis
        Cordis --> Builtins
        Cordis --> ExtPlugins
    end

    subgraph IPC1["进程间零端口信道"]
        MsgPort["Chromium MessagePort (原生 Uint8Array 零拷贝)"]
        Pipes["OS 匿名管道: stdin/stdout (JSON-RPC) + fd 3/4 (二进制流)"]
    end

    subgraph Host["引擎中立纯 Rust 宿主 (vplatform-host, PlatformBundledEnv 运行)"]
        Loader["PluginLoader (扫描内置 / NFS / 用户 plugin.toml)"]
        Supervisor["通用 DaemonSupervisor + TaskRunner (进程树 killpg)"]
        Services["通用基础服务: vp-workspace | vp-vcs | vp-search | vp-fim | vp-wave(wellen)"]
        EnvScrub["双环境隔离调度器 (PlatformBundledEnv / HostCleanEnv)"]
        Loader --- Supervisor --- Services --- EnvScrub
    end

    subgraph BundledSidecars["受管现代插件侧车 (0700 私有 Unix Socket / stdio, 0 TCP 端口)"]
        EngineA["任意分析/LSP 引擎插件 (如 vp-plugin-vericore, ruff, 第三方 C++20/Rust 引擎)"]
        WaveExt["可选私有扩展侧车 (如企业内网 .fsdb Reader)"]
    end

    subgraph HostOS["纯净宿主环境 (HostCleanEnv 还原原始 PATH/LD_LIBRARY_PATH)"]
        Term["内置终端 PTY (plugin-terminal)"]
        CommEDA["宿主工具链与仿真器 (vcs / verdi / spyglass / verilator / sbt / mill / host python venv)"]
    end

    Builtins <--> MsgPort
    ExtPlugins <--> MsgPort
    MsgPort <--> Pipes <--> Supervisor
    EnvScrub -- "PlatformBundledEnv (私有高版本 ld-linux)" --> EngineA
    EnvScrub -- "PlatformBundledEnv (私有高版本 ld-linux)" --> WaveExt
    EnvScrub -- "HostCleanEnv (净化还原)" --> Term
    EnvScrub -- "HostCleanEnv (净化还原)" --> CommEDA
```

### 3.1 为什么全链路能做到 0 个 TCP 端口？

1. **前端与外部插件资源加载（0 HTTP 端口）**：微端通过自定义协议 `app://workbench/` 加载内置内核，并通过带严格路径越界防护的只读协议 `app://plugins/<plugin-id>/` 动态加载内置与外部离线插件的 ESM 入口（`web/index.mjs`），**不开任何本地 HTTP 端口**。
2. **渲染进程 $\leftrightarrow$ 微端主进程（0 网络端口）**：使用 Chromium 原生 `ipcRenderer` / `MessagePort` 共享内存信道，直接传递零拷贝 `Uint8Array` / `ArrayBuffer`。
3. **微端主进程 $\leftrightarrow$ `vplatform-host`（0 网络端口）**：微端外壳仅保留 ~150–200 行薄窗口与管道胶水，直接 `spawn` 启动 `vplatform-host`，通过操作系统**匿名管道（`stdin/stdout` 控制面 + `fd 3/4` 二进制数据面）**全双工通信。
4. **`vplatform-host` $\leftrightarrow$ 任意插件侧车（0 网络端口）**：所有受管原生引擎均通过当前用户 `0700` 私有目录下的 **Unix Domain Socket**（`/tmp/vplatform-$UID/<plugin-id>-<pid>.sock`）或 `stdio` 管道通信。
5. **级联退出防僵尸进程**：主窗口关闭触发管道 `EOF` 后，`vplatform-host` 按进程组（`killpg`）级联优雅回收全部受管 Daemon 与任务子进程树，绝不在共享服务器上留存孤儿进程。

### 3.2 `HostTransport` 抽象与未来多形态无缝演进

前端 `Cordis` 内核与所有插件严禁直接依赖 Electron 或 Tauri API，统一经由抽象 `HostTransport` 通信：
* **`shells/micro-client`（当前主力交付）**：面向 CentOS 7.9 / Rocky 9 / Ubuntu 24.04 VNC 与本地 Linux 桌面的自包含 Chromium 微端（内置高版本私有运行时闭包，解压即用）。
* **`shells/tauri`（可选现代轻量壳）**：面向 Windows / macOS / 现代 Linux 办公机的 ~10MB Tauri V2 原生壳，复用 `tauri::ipc::Channel<Vec<u8>>`。
* **`RemoteSshTunnelTransport`（未来远程算力模式）**：待企业 IT 开放 SSH 通道后，办公机客户端通过 `ssh <server> vplatform-host --stdio` 复用完全相同的 `stdio` 帧协议直连远端算力机，**前端与后端插件 0 行代码改动**。

### 3.3 企业 VNC 环境专项渲染优化（`VNC Crisp Mode`）

* 在 CentOS 7.9（`kernel 3.10`）与 VNC 软渲染环境下自动注入 `--no-sandbox --disable-gpu`，防止非特权 User Namespaces 缺失导致闪退；
* 默认关闭 CSS `backdrop-filter` 模糊、扩散阴影与过渡动画；原理图与波形 Canvas 仅在交互时按脏区重绘（静止严格 0 FPS）；
* 优先以**免 FUSE 可重定位目录包（`.tar.zst` / `.tar.gz`）**交付（兼顾可选 AppImage），启动耗时 < 0.5 秒。

---

## 4. 高版本私有运行时闭包（High-Version Runtime Closure）与双环境策略

作为统一平台，VPlatform 必须向下屏蔽老旧 CentOS 7.9（`glibc 2.17`）对现代工具链的枷锁，使 **任何内置或第三方原生插件（包括 `CI-VeriCore`、纯 Rust `ruff`、现代 C++20 引擎插件）都能自由使用最新编译器编译并零障碍运行**。

### 4.1 私有运行时与分层插件目录布局

```text
vplatform-<ver>-linux-x86_64/
├── vplatform                        # 唯一入口脚本（备份宿主环境快照 + 私有 loader 启动微端）
├── runtime/
│   ├── ld-linux-x86-64.so.2         # 随包高版本动态链接器
│   ├── lib/                         # 完整闭包的现代 glibc (>=2.35), libstdc++, libgcc_s, X11/GTK3/NSS 等 .so
│   └── share/fonts/                 # DejaVu Sans Mono + Noto Sans CJK (配独立 FONTCONFIG_FILE)
├── bin/
│   ├── vplatform-shell              # 极薄 Chromium 微端外壳（0 业务逻辑）
│   └── vplatform-host               # 引擎中立纯 Rust 宿主监管器（不含任何特定 EDA 引擎）
├── web/                             # 编译后的 Cordis 微内核与核心 UI 插件静态资源
├── plugins/                         # 随包默认插件目录（可删/可替，遵循标准 plugin.toml 公约）
│   └── vp-plugin-vericore/          # 默认 SV/Verilog 引擎插件（含 plugin.toml, web/index.mjs, bin/vericore-cli）
└── tools/
    └── packs/                       # 可选离线重型工具扩展槽（不塞进基础 120MB 包，按需投递即插即用）
                                     # 如 pack-vcs / pack-formal / pack-scala-hdl / pack-python-cocotb
```

外部扩展插件还可通过另外两级只读/用户路径自动发现（详见 [02-plugin-extension-spec.md](./02-plugin-extension-spec.md)）：
* **`$VPLATFORM_PLUGIN_PATH`**（例如企业共享只读 NFS 目录 `/proj/eda_tools/vplatform/plugins/`，全组零安装共享外部插件）；
* **`~/.vplatform/plugins/`**（工程师个人离线扩展插件目录）。

### 4.2 双环境执行策略（彻底杜绝 `LD_LIBRARY_PATH` 污染宿主工具）

1. **入口快照（`vplatform` 启动脚本最首行）**：在触碰任何私有库路径前，把宿主原始环境备份为 `VP_ORIG_PATH`、`VP_ORIG_LD_LIBRARY_PATH`、`VP_ORIG_XDG_DATA_DIRS`、`VP_ORIG_XDG_DATA_HOME`、`VP_ORIG_FONTCONFIG_FILE`；仅在最终 `exec "$VP_ROOT/runtime/ld-linux-x86-64.so.2" --library-path "$VP_ROOT/runtime/lib" ...` 时激活私有运行时。
2. **`PlatformBundledEnv`（供平台自身与现代插件侧车使用）**：当插件在 `plugin.toml` 或 `ctx.task` 中声明 `env_mode = "platform-bundled"` 时，`vplatform-host` 通过随包高版本 `ld-linux` 与 `runtime/lib`（叠加插件私有 `lib/`）启动该进程，让现代 C++20/Rust 插件在 CentOS 7.9 上即插即用。
3. **`HostCleanEnv`（供终端、商业 EDA 与宿主 Python/JVM 工具链使用）**：当拉起内置终端 PTY（`plugin-terminal`）、商业仿真/综合工具（`vcs`、`verdi`、`xrun`、`spyglass`、`bsub`）、`cocotb` VPI 仿真进程（需与宿主 `simv` 共享 ABI）、或宿主 `module load` 提供的 JDK/SBT/Mill/Python venv 时，**强制清空私有库路径并从 `VP_ORIG_*` 完整还原宿主纯净环境**，彻底避免 `GLIBC` 版本冲突。

---

## 5. Monorepo 工程拓扑与防单体退化硬门禁

```text
VPlatform/
├── README.md
├── LICENSE                          # MIT
├── Cargo.toml                       # Rust Workspace（MIT，零 GPL/LGPL 链接）
├── pnpm-workspace.yaml              # TypeScript Monorepo Workspace
├── docs/
│   └── architecture/
│       ├── 00-system-blueprint.md           # 本文档
│       ├── 01-contracts-and-protocols.md    # 引擎中立核心契约与协议规范
│       ├── 02-plugin-extension-spec.md      # 插件扩展公约与三大标杆插件样板
│       └── 03-roadmap-and-migration-plan.md # 路线图、老 VEdit 提纯与门禁规范
├── crates/                          # 引擎中立纯 Rust 宿主与通用后端服务
│   ├── vp-protocol/                 # 双通道帧协议、JSON-RPC 类型、双坐标系与 CJK 换算器
│   ├── vplatform-host/              # 主控二进制：PluginLoader、DaemonSupervisor、TaskRunner、双环境调度
│   ├── vp-workspace/                # 提纯自老 VEdit vd-config：工业 .f/-F/变量/多 Target 解析
│   ├── vp-vcs/                      # 提纯自老 VEdit vd-vcs：Git + SVN 读写隔离异步服务
│   ├── vp-search/                   # 提纯自老 VEdit vd-search：RE2 工程搜索与校验替换
│   ├── vp-fim/                      # 提纯自老 VEdit vd-fim：纯 rustls 内网 FIM 客户端
│   └── vp-wave/                     # 基于 wellen 的波形数据面（按时间查值、LOD 视口桶、私有 FSDB 槽）
├── packages/                        # TypeScript 微内核与零特权内置插件集
│   ├── contracts/                   # 100% 引擎中立的平台契约类型、Provider 接口与 Cordis 声明合并
│   ├── kernel/                      # Cordis 运行时 + Dockview 布局 + 外部插件动态加载器 + HostTransport
│   ├── plugin-workspace/            # 文件树、From filelist (N) 外部 IP 组、工程变量与约束面板
│   ├── plugin-vedit/                # 极薄 Monaco 多语言编辑器插件（实现抽象 ctx.editor，接入 ctx.lsp）
│   ├── plugin-chipinsight/          # 引擎中立虚拟违例看板、RCA 根因簇与对象级 Waiver 治理台
│   ├── plugin-schematic/            # 引擎中立 elkjs + Canvas2D/rbush 按需原理图画布（联动 SourceMap）
│   ├── plugin-waveform/             # Surfer WCP 控制桥 + 内嵌波形视口 + 三窗值反标
│   ├── plugin-vcs/                  # Git / SVN 工作区、历史与 Diff 面板
│   ├── plugin-search/               # 工程级搜索替换面板
│   ├── plugin-terminal/             # xterm.js + portable-pty（强制 HostCleanEnv）
│   ├── plugin-ai-fixer/             # 消费中立诊断/原理图/沙盒校验契约的 AI 修复与 MCP 桥
│   └── plugin-vericore/             # 默认 CI-VeriCore 适配插件（严格遵守外部插件同等公约，零内核特权）
├── shells/
│   ├── micro-client/                # 主力：~150 行薄 Electron 纯渲染微端（0 Node 业务、0 端口）
│   └── tauri/                       # 可选：现代 Win/macOS/Linux 10MB Tauri V2 外壳
└── packaging/
    └── runtime/                     # 高版本私有运行时闭包构建、ldd 审计、双宿主容器验证脚本
```

### 防单体退化与引擎中立的 5 条硬门禁（编译期与 CI 强制拦截）

1. **内核纯净度红线**：`packages/kernel` 严禁依赖 `monaco-editor`、`elkjs`、`xterm` 或任何 `packages/plugin-*`。
2. **兄弟插件零直接耦合**：任意两个 `packages/plugin-*` 之间严禁互相 `import` 源码，跨插件协作一律通过 `@vplatform/contracts` 的 Cordis Service 与 Provider 注册表完成。
3. **引擎中立红线（Engine Neutrality Gate）**：`packages/contracts`、`packages/kernel`、`crates/vplatform-host` 以及所有通用 UI 消费插件（`plugin-vedit`、`plugin-chipinsight`、`plugin-schematic`、`plugin-waveform`、`plugin-ai-fixer`）中**严禁出现对 `CI-VeriCore` 或其他特定第三方工具名的硬编码依赖**，确保任何引擎插件移除后工作台仍可干净启动并替换为其他实现。
4. **动态按需挂载**：所有内置与外部插件均通过 `plugin.toml` + 动态 ESM `import()` 按 Profile 或激活事件挂载。
5. **单向依赖 DAG 校验**：`contracts` $\leftarrow$ `kernel` $\leftarrow$ `plugin-*`（相互独立） $\leftarrow$ `shells/*`（装配 Profiles）。
