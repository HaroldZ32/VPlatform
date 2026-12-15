# VPlatform 实施路线图、老 VEdit 提纯计划与工程门禁规范（Roadmap & Migration Plan v1.1）

> **文档状态**：Implementation Plan Baseline（v1.1）  
> **关联文档**：[总体系统架构蓝图](./00-system-blueprint.md) | [核心契约与协议规范](./01-contracts-and-protocols.md) | [插件扩展公约与外部插件规范](./02-plugin-extension-spec.md)  
> **协同策略**：以引擎中立底座为先，与默认引擎插件 `CI-VeriCore`（M1-T5 生产试跑 → M2 L3 网表/工艺库/逻辑锥 → M3 Auto-Formal）同步互锁，并在 M4 以独立外部插件仓完成 `vp-ext-cocotb` 与 `vp-ext-scala-hdl` 真实生态闭环验证。

---

## 1. 老 `VEdit` 资产无损提纯与重构指南

早期 `VEdit`（MIT 许可）虽在 C++ Qt6/KF6/KTextEditor 宿主层与冷启动 `slang` 架构上存在瓶颈，但其底层沉淀了 4 个 **零 GUI 依赖、`#![forbid(unsafe_code)]`、经过真实 E2E 验证的纯 Rust crate**。将其按以下规则无损提纯迁入 `VPlatform/crates/`：

| 源 Crate（老 `VEdit`） | 目标 Crate（`VPlatform`） | 核心保留能力 | 迁移重构改造项 |
| :--- | :--- | :--- | :--- |
| `crates/vd-config` | **`crates/vp-workspace`** | `.f` 变量展开（`$NAME`/`${}`/`$()`/`$$`/`~/`）、工程变量表 > 环境变量、缺失变量批量收集、16 层嵌套环检测、配置分层溯源（Provenance）、`ApiKey` 密钥自动脱敏、不越过 `$HOME` 的发现边界 | ① 严格区分 `-f`（相对顶层基准目录）与 `-F`（相对当前子 `.f` 目录）；<br>② 扩展多 `Target`、`generators[]` 与 `verification[]` 槽位及 `.lib/.libdb`/约束路径管理；<br>③ 剥离 `vd-ffi` C ABI，直接作为中立 `TargetSnapshot` 生产者发布 `'workspace/snapshotChanged'` |
| `crates/vd-vcs` | **`crates/vp-vcs`** | 异步 **Git + Subversion (SVN)** 双后端、读写命令严格不相交白名单安全闸门、高危操作二次确认元数据、纯环境变量无落盘凭据 | ① 彻底剥离 `start/poll/free` C 指针轮询状态机，改为原生 Tokio `async` 服务；<br>② 接入 `vplatform-host` 的 `PlatformBundledEnv`（bundled git/svn）与 `HostCleanEnv` 双环境调度 |
| `crates/vd-search` | **`crates/vp-search`** | 纯 Rust `regex`（RE2 线性复杂度）全工程搜索与落盘前校验替换 | 直接挂载为 `vplatform-host` 流式分页 RPC 服务 |
| `crates/vd-fim` | **`crates/vp-fim`** | 纯 `ureq + rustls`（零 OpenSSL 动态库绑定）内网 FIM 补全客户端 | 保留零 OpenSSL 红线，复用 `ApiKey` 脱敏模型供 `@vplatform/plugin-ai-fixer` / FIM 消费 |

### 明确退役部分
* **C++ Qt6 / KF6 / KTextEditor 与 CMake 体系（`src/*`）**：由 `packages/kernel`（Cordis + Dockview）与 5 个薄前端插件取代。
* **`crates/vd-ffi`**：随全面转向纯 Rust Host + 双通道异步管道永久移除。
* **`crates/vd-deeplint`、`crates/vd-lsp`、`vd-app`**：由标准分析/LSP 引擎插件（默认 `vp-plugin-vericore`）全面接管；同时将其验证过的中文注释 UTF-8/UTF-16 列号换算规则沉淀到 `vp-protocol` 单元测试中。

---

## 2. 五阶段实施路线图（M0 → M4）

### Milestone 0（M0）：高版本私有运行时闭包 + 零端口微端底座 + 通用插件加载器

**核心目标**：立住引擎中立的微内核骨架、高版本 Linux 私有运行时打包管线、`PluginLoader`（`plugin.toml` + `app://plugins/`）与通用 `DaemonSupervisor` / `TaskRunner`。本阶段既完成全平台底座，又立刻为 `CI-VeriCore` M1-T5 进 CentOS 7.9 生产服务器试跑提供高版本运行时壳。

| 任务 ID | 任务名称 | 核心交付物 | 量化验收标准（AC） |
| :--- | :--- | :--- | :--- |
| **M0-T1** | Monorepo 基座与门禁脚手架 | `Cargo.toml`、`pnpm-workspace.yaml`、`rust-toolchain.toml`、`deny.toml`、引擎中立 `packages/contracts`、`packages/kernel` 骨架与 ESLint 插件边界/中立性门禁 | `cargo clippy -- -D warnings`、`cargo deny check`、TS `tsc --build` 及边界/中立性负控测试全绿 |
| **M0-T2** | 双通道零端口宿主、通用 `PluginLoader` 与 `DaemonSupervisor` | `crates/vp-protocol`（JSON-RPC + 9 字节二进制帧 + CJK 双坐标系）；`crates/vplatform-host`（`stdio + fd 3/4` 主控、多级 `plugin.toml` 扫描器、通用 `ctx.daemon` + `ctx.task` 进程树 `killpg`、`PlatformBundledEnv`/`HostCleanEnv` 调度） | 使用合成 Mock 侧车插件（无任何真实 EDA 依赖）通过 `plugin.toml` 验证 Unix Socket 拉起、单连接多路复用、`EPIPE` 降级与父管道 `EOF` 1s 内零残留回收 |
| **M0-T3** | 自包含微端壳与零端口外部 ESM 动态挂载 | `shells/micro-client`（~150 行薄 Electron 纯渲染壳、`app://workbench/` 与防越界 `app://plugins/<id>/` 协议、`importmap` 单例共享、`VNC Crisp Mode`）；`packages/kernel`（Cordis `Context`、`Dockview` 布局、热装/热卸） | 外部测试插件放入 `$VPLATFORM_PLUGIN_PATH` 可不重编微端动态加载并干净卸载；`ss -tulpn` / `/proc/<pid>/net/tcp` 审计 **TCP 监听端口 == 0** |
| **M0-T4** | 高版本私有运行时闭包与双宿主容器验证 | `packaging/runtime/`（锁哈希现代构建镜像、`ld-linux` + 高版本 `glibc/libstdc++` + X11/GTK3/NSS + DejaVu/Noto CJK 字体、无头 CLI 包装与可重定位目录包） | **CentOS 7.9（`glibc 2.17`）**与 **Ubuntu 24.04 / Rocky 9** 双容器矩阵验证：① 微端与受管测试插件均通过包内 `ld-linux` 运行（`/proc/<pid>/maps` 断言）；② `HostCleanEnv` 探针证明子 shell `LD_LIBRARY_PATH` 已净化还原 |

---

### Milestone 1（M1）：核心工作台 MVP + 老 `VEdit` 提纯插件化 + `vp-plugin-vericore` 标杆接入

**核心目标**：交付可投入日常 RTL 研发与签核试跑的 **v0.1 工作台**；并通过严格按公开插件公约接入 `vp-plugin-vericore`，验证内核与 UI 消费插件的 100% 引擎中立性。

| 任务 ID | 任务名称 | 核心交付物 | 量化验收标准（AC） |
| :--- | :--- | :--- | :--- |
| **M1-T1** | 提纯 `vp-workspace` + `plugin-workspace` | 移植 `vd-config`（补 `-F`、多 Target、`generators`/`verification` 槽位）；交付 `Files` 文件树（含 `From filelist (N)` 与诊断状态点）、`Project` 面板、缺失变量弹窗 | 含嵌套 `-f/-F`、`$ENV` 与外部 IP 的真实 `.f` 工程零崩溃，正确广播 `'workspace/snapshotChanged'` |
| **M1-T2** | `plugin-vedit`（多语言 Monaco + `ctx.lsp`）+ `vp-plugin-vericore` 接入 | 交付多语言 `LspRouterService` 与极薄 `plugin-vedit`（含 50ms 大文件 `didChange` 防抖、CJK 列精度、Diff 预览）；按 `02-plugin-extension-spec.md` 样板 A 交付 `plugins/vp-plugin-vericore/`（含 `plugin.toml` + `bin/vericore-cli`） | 100 模块工程修改单模块 Body 波浪线刷新 < 100ms；中文注释行高亮/跳转 0 偏移；**移除 `plugins/vp-plugin-vericore/` 后工作台无报错正常启动并优雅降级** |
| **M1-T3** | `plugin-chipinsight`（引擎中立看板 + Waiver + 层级树） | 直连中立 `ctx.diagnostics` / `ctx.waiver` / `ctx.hierarchy` 实现虚拟违例表、Module 树、对象级 Waiver 增删/晋升/Stale 审计与 SARIF 导出 | 10 万条模拟违例滚动 60fps；新增 Waiver 后经 `'analysis/revisionChanged'` 同帧同步刷新编辑器波浪线与模块树计数 |
| **M1-T4** | 研发套件插件（`search` / `vcs` / `terminal` / `fim`） | 提纯 `vp-search`、`vp-vcs`、`vp-fim` 交付对应插件；交付 `plugin-terminal`（`xterm.js` + `portable-pty`，强制 `HostCleanEnv`） | Git 与 SVN 真实仓库 E2E 全绿；内置终端执行宿主原生二进制零 `GLIBC` 冲突 |

---

### Milestone 2（M2）：按需逻辑锥原理图 + Graph-RCA + 沙盒验证 AI 修复（同步 `CI-VeriCore` M2）

**核心目标**：完善静态签核视觉与智能闭环，所有高级视图均仅消费中立 Provider 契约。

| 任务 ID | 任务名称 | 核心交付物 | 量化验收标准（AC） |
| :--- | :--- | :--- | :--- |
| **M2-T1** | `plugin-schematic`（按需局部原理图画布） | WebWorker `elkjs` 增量锚定布局 + Canvas2D/`rbush`；消费 `SchematicDataProvider`（Stage-A 模块穿透图 → Stage-B 故障逻辑锥与 `CombLoop` 环高亮），并集成 `ctx.sourcemap` 跨层跳转入口 | 100 节点逻辑锥布局 < 80ms；增量展开无剧烈跳变；VNC 静止态重绘率严格 0 FPS |
| **M2-T2** | Graph-RCA 根因折叠 + 工艺库/约束热重载面板 | `ChipInsight` 升级按 `cluster_id` 折叠展示根因簇；`Workspace` 支持 `.libdb` 与约束文件热重载广播 | 同源衍生告警一键折叠；约束更新后受影响诊断与逻辑锥增量刷新 |
| **M2-T3** | `plugin-ai-fixer`（中立沙盒验证闭环 + MCP 桥） | 消费中立 `ctx.diagnostics`、`ctx.schematic`、`ctx.ai.verifyCandidatePatch` 与 `ctx.editor.previewPatchDiff`；可选暴露 MCP Server | 合成 RTL 缺陷自动生成补丁、经注册的沙盒校验器确认 0 新增错误并呈现 `PatchVerificationBadge` 供人工审批 |

---

### Milestone 3（M3）：`WCP + wellen` 波形联动 + 反例/仿真失败定位 + 可选 Tauri/SSH 壳（同步 `CI-VeriCore` M3）

| 任务 ID | 任务名称 | 核心交付物 | 量化验收标准（AC） |
| :--- | :--- | :--- | :--- |
| **M3-T1** | `crates/vp-wave`（`wellen` 数据面 + 私有 `.fsdb` 槽） | 纯 Rust `wellen` 实现 VCD/FST/GHW 毫秒级索引、`queryValuesAtTime` 与视口 LOD 二进制流；开放 `WaveformBackend` 子进程扩展协议 | 1GB+ `.fst` 索引 < 1s，缩放单帧载荷 < 32KB；外部 Mock 后端可无损接入 |
| **M3-T2** | `plugin-waveform`（WCP 控制 + 三窗反标 + 通用反例定位） | Surfer WCP 桥 + `ScopePrefixMapper` + 游标联动反标 `VEdit` 与 `Schematic`；实现 `openCounterexampleOrFailureTrace` 承接 Formal 反例（及未来 `cocotb` 断言失败） | 拖动游标时源码与原理图同步反标对应拍信号态（含 `X/Z`）；Formal 反例一键锁定触发周期 |
| **M3-T3** | 可选轻量桌面壳与远程算力传输（`shells/tauri` + `RemoteSshTunnelTransport`） | 基于 Tauri V2 产出 ~10MB Win/macOS/现代 Linux 客户端，复用 `stdio` 帧经 SSH 直连远端无头宿主 | 全部插件与 Rust 服务 0 行修改，远程操作无感延迟 |

---

### Milestone 4（M4）：独立外部插件生态验证（Out-of-Tree `vp-ext-cocotb` & `vp-ext-scala-hdl`）

**核心目标**：真正走出母工程 Monorepo，在**完全独立的外部 Git 仓库**中开发并交付前两款官方生态扩展插件，以实战检验平台扩展公约、NFS 共享投递与双环境隔离的成熟度。

| 任务 ID | 任务名称 | 核心交付物 | 量化验收标准（AC） |
| :--- | :--- | :--- | :--- |
| **M4-T1** | 独立插件 SDK 发布与脚手架工具 | 发布 `@vplatform/contracts` 独立包与 `create-vp-plugin` 模板（内置 `plugin.toml` 校验器与 ESM 打包配置） | 外部独立目录不克隆 `VPlatform` 源码即可 `pnpm build` 产出合法 `.vpext` 插件包 |
| **M4-T2** | 独立仓库交付 **`vp-ext-cocotb`**（Python `cocotb 2.0`） | 复用 `TargetSnapshot` 自动驱动 `cocotb_tools.runner`（Verilator/VCS），`PlatformBundledEnv` 跑自带 `ruff server`、`HostCleanEnv` 跑仿真器 VPI；测试失败自动调用 `ctx.waveform.openCounterexampleOrFailureTrace` | 扔进 `$VPLATFORM_PLUGIN_PATH` 共享目录后免重编平台即生效；真实 Verilator `cocotb` 失败用例自动弹出 `.fst` 波形与原理图定格在断言失败拍 |
| **M4-T3** | 独立仓库交付 **`vp-ext-scala-hdl`**（SpinalHDL / Chisel） | 支持 `sbt`/`mill`/`scala-cli` 离线生成并联动 `ctx.workspace.reload()`；实现 `SourceMapProvider` 解析 `// @[...]` 与 `// @ ... l<N>`；提供 L0 零 JVM 降级与可选 L1 `metals` 挂载 | 在合成 Chisel/SpinalHDL 工程中生成 `.sv` 触发 Lint 违例后，可从看板与原理图一键直跳上游 `.scala` 精确源码行 |

---

## 3. 工程质量门禁与防事故铁律

自 M0 起固化 7 条硬门禁（统一收口至 `scripts/gates.sh` 与 GitHub Actions 并行 CI）：

1. **许可合规红线（License Gate）**：`cargo deny check licenses advisories bans` 强拦截任何意外静态/动态链入的 GPL / LGPL 依赖；所有随包组件必须产出 SHA-256 锁定校验（`fail-closed`）与 `THIRD_PARTY_NOTICES.md`。
2. **插件边界与防“假绿”门禁（Boundary Gate）**：ESLint + TS Project References 强制锁死单向依赖 DAG；每次构建门禁输出实际编译与挂载的插件清单，并保留**负控证伪用例**证明越界依赖或未接线插件必然红灯。
3. **引擎中立与外部插拔门禁（Engine-Neutrality Gate）**：静态检查 `packages/contracts`、`packages/kernel`、`crates/vplatform-host` 及通用 UI 插件中 **0 处特定引擎硬编码**；CI 自动跑一次“移除默认引擎插件 + 加载外部路径 Mock 插件”的冷启动 E2E 测试，确保母平台绝不退化为绑定单一工具的死架子。
4. **全链路零端口审计门禁（Zero-Port Gate）**：完整拉起微端 $\rightarrow$ `vplatform-host` $\rightarrow$ 受管插件侧车后，扫描进程树断言 **TCP 监听端口 == 0**，且退出后 0 残留子进程。
5. **双环境隔离与防污染门禁（Env Scrubbing Gate）**：启动自检通过 `/proc/<pid>/maps` 断言微端与 `platform-bundled` 侧车加载包内 `runtime/ld-linux` 与 `libc.so.6`；同时断言 `HostCleanEnv` 子进程与内置终端完全不含 `runtime/lib`。
6. **CJK 双坐标精度门禁（Coordinate Gate）**：含中文注释、Tab 与多字节符号的合成 RTL 回归集强制双向验证 `SourceSpan1Based`（1-based UTF-8）$\leftrightarrow$ `LspRange0Based`（0-based UTF-16）0 偏移。
7. **不可变证据留档与安全卫生（Evidence Hygiene）**：每个里程碑结项产出带时间戳与 Commit 状态的不可变 `evidence/<milestone>/AC-MATRIX.md`；严禁提交密钥、客户私有 RTL、商业 `.lib` 或闭源 EDA 二进制。
