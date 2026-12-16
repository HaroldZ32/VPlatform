# VPlatform — 面向 EDA 研发的微内核统一插件工作台

> **当前状态**：工作台已实现 M1 基础 RTL 研发、M2 原理图与 AI 修复、M3 波形和远程连接。各里程碑的验收记录对应 [M1 `608bd1c`](./evidence/m1/README.md)、[M2 `ed10ef0`](./evidence/m2/README.md) 和 [M3 `580081d`](./evidence/m3/README.md)。Electron 是便携桌面的默认入口，Tauri 与 SSH 是可选入口。M4 的离线插件 SDK 随发布包提供，Scala HDL 与 cocotb 的独立集成按路线图推进。
>
> **核心理念**：借鉴 **Cordis / DeepSeek Harness** 的 **“万物皆插件（Everything is a Plugin）”** 与 **“一切引擎皆对等插件（Zero Privileged Tools）”** 构想，以引擎中立微内核、零端口自包含微端与高版本私有运行时，统一承载 RTL 编码、静态签核、按需原理图、波形调试、上游硬件生成、下游自测仿真与沙盒闭环 AI 修复。

---

## 快速启动（Linux x86_64）

从同一个 Release 下载 `vplatform-<版本>-linux-x86_64.tar.zst` 和 `SHA256SUMS`，在有 X11 或 VNC 会话的机器上运行以下命令。将 `0.1.0` 改为下载的版本号。

```bash
version=0.1.0
sha256sum --check --ignore-missing SHA256SUMS
zstd -dc "vplatform-${version}-linux-x86_64.tar.zst" | tar -xf -
cd "vplatform-${version}-linux-x86_64"
./vplatform --workspace /path/to/rtl-project
```

便携包附带 Electron、Rust 宿主和外部引擎适配层。项目所需的计算引擎和商业 EDA 工具可按需单独配置。无图形会话时可用 `./vplatform serve --stdio-mux` 连接远程客户端。用独立插件 SDK 开发扩展时，解压 `vplatform-sdk-<版本>.tar.gz`，按包内 `README-SDK.md` 使用 Node.js 22.13.0 或更新版本离线构建。

## 插件设置

用 **Edit → Plugin Settings…** 或 **Ctrl+,** 打开统一设置窗口。命令面板也可搜索 `Plugin Settings`。左侧列出已激活插件的设置页，工程和分析工具原有的设置入口会直接选中对应页面。

- **VEdit · Editor** 可筛选显示、换行、缩进、光标和补全选项。修改立即应用到打开的代码编辑器，偏好保存在当前用户的本地存储中。字号设为 0 时跟随工作台。启用缩进检测时，文件内容优先，设置的制表宽度和空格选项作为后备值。修改缩进偏好不会重写源文件。
- **VEdit · Keyboard Shortcuts** 可重新绑定快捷键。恢复编辑器默认设置会保留快捷键。
- **FIM · Inline Completion** 默认关闭。在标准编辑器中用 `Alt+\` 请求补全。分析规则页在相应插件激活后出现，需打开工程并连接支持规则配置的引擎。

对比视图保持逐行对齐。基础文本编辑器仅使用手动缩进设置。添加插件页面请参考[插件设置页接口](./docs/architecture/02-plugin-extension-spec.md#plugin-settings)。

## 工程导入与多 Target 设置

用 **Open Folder** 选择工程根目录，再用 **Import .f** 选择共享 filelist。未指定 filelist 时会预览根目录的 `*.f` 和 `*.F`，第一次手动导入只保存选中的文件。已配置的工程可以用 **File → Open Project File…** 或 `./vplatform --workspace /path/to/vplatform.toml` 打开。**Ctrl+O** 单独编辑文件，无需加载工程，也不会自动导入 filelist。

在 **Project → Project Settings & Libraries…** 中填写 Target 名称、用途、Top Module、共享和专属 filelist、库搜索路径和库名。每行一项，路径相对工程根目录。点击 **Save Project** 保存工程。用 **New Target** 新建另一套配置，工具栏可切换，勾选 **Open this target by default** 设置下次打开的默认项。**Hierarchy → Set Top…** 可直接设置当前 Target 的顶层模块，留空继承 `[project].top_module` 或交给分析引擎推断。生成层次树需要可用的分析引擎。

主题、字号和 VNC Crisp 在修改时立即保存在当前用户的工作台本地存储中，切换工程时保留。首次迁移时，尚未设置的选项优先从个人 `$XDG_CONFIG_HOME/vplatform/vplatform.toml` 读取，再从旧工程的 `[ui]` 读取。打开旧工程不会修改文件，下一次 **Save Project** 会移除工程的 `[ui]`。

根目录 `vplatform.toml` 示例

```toml
[project]
default_target = "lint"
filelists = ["rtl/design.f"]

[targets.lint]
kind = "lint"
top_module = "soc_top"
filelists = []
lib_search_paths = ["libs/lint", "$PDK_ROOT/lib"]
lib_names = ["stdcells.lib", "sram.libdb"]

[targets.sim]
kind = "sim"
top_module = "tb_top"
filelists = ["tb/sim.f"]
lib_search_paths = ["libs/sim"]
lib_names = ["stdcells.v", "sram.sv"]
```

库按搜索路径顺序取第一个匹配项，未指定目录时在工程根目录查找。建议写完整文件名。省略后缀时，仿真优先查找 HDL 模型，其他用途优先查找单元库。未找到的库在 Project 面板报告。原有 `libdb_paths` 与 filelist 中的 `-y`、`+libext+` 保持有效。手工修改 TOML 后在 Project 面板点击 **Reload**。界面写入会重新格式化 TOML，请将需要保留的注释另行记录。

---

## SVN 提交和历史

按 **Ctrl+Alt+C** 打开 Source Control。点文件旁的 **+** 加入本次提交，点 **−** 取消选择。在顶部输入说明，按 **Ctrl+Enter** 或点 **Commit**。提交只包含选中的磁盘文件，未保存的内容请先保存。选中的未跟踪文件会在提交前执行 `svn add`。提交失败后，已执行的 `svn add` 仍会保留。

- **Project BASE** 显示当前工程目录本地修订号。系统有 `svnversion` 时，混合版本工作副本还会显示 **Mixed** 范围。**Last app update** 记录本应用上次成功执行整体 Update 后的目录版本。外部 SVN 命令和单文件更新只影响实际本地版本，不会改写这条记录。
- 单击工作树文件可查看本地 **BASE** 和 **Last changed**。如文件在 r97 修改，随后工作副本整体更新到 r120，显示的两个版本分别是 r120 和 r97。底部状态栏跟随 VEdit 当前文件。
- 目录自身有版本变更时会单独列出。比如忽略文件会修改父目录的 `svn:ignore`，可用 **+** 单独提交该目录的属性。工作副本根目录显示为 `.`。只修改文件内容不会额外列出父目录。
- 双击变更文件可比较工作副本与 BASE。右击 **SVN Revert…**，核对文件名并确认即可还原。编辑器有未保存修改时会阻止还原。
- **Project files only** 按当前工程快照过滤，隐藏的文件会移出本次提交。Files 中右击文件，选择 **Add to Project** 或 **Remove from Project**。结果写入 `vplatform.toml` 的 `[project].source_files` 和 `excluded_files`，对所有 Target 生效。移除保留磁盘文件和原始 filelist。
- **File history** 跟随当前编辑窗格。双击修订与文件上一次实际修改比较，勾选两条或填两个修订号可做任意版本比较。右击可与 BASE、HEAD 或当前缓冲区比较，也能打开只读快照。File 菜单也提供当前文件的 SVN 历史和 BASE 比较。
- **History** 查看工作副本历史。**Project History** 只列出工程目录内的变更，包括未加入 filelist 的文件。双击变更路径比较修改前后内容，复制项会读取来源路径和修订。
- **···** 提供批量操作、补丁、分支、工作副本和仓库书签。右击文件可以管理 changelist、重命名或忽略。**File → SVN Checkout…** 可检出到空目录。仓库 URL 支持 `file://`、`svn://`、HTTP 和 HTTPS，使用宿主 SVN 的认证配置。分支操作使用 `^/branches/name` 形式的仓库相对路径。
- 面板空闲时每 30 秒检查本地变化。可在 **···** 开启远端轮询。

## VEdit 编辑和定位

微端随包提供 Monaco、TextMate 语法和 Oniguruma。打开 Verilog 或 SystemVerilog 文件即可离线高亮。条件编译灰化使用当前工程宏及本文件里的定义，未展开外部头文件。底栏可以切换缩进类型、宽度、编码和换行符。**Reopen as** 用指定编码重读磁盘，要求先保存当前编辑。**Save as** 用指定编码写回当前文件。无法无损转换时会保留原文件并提示错误。格式化请求传递当前缩进设置，实际排版还取决于外部格式化器。

| 操作 | 默认快捷键或入口 |
|---|---|
| 选中矩形区域，或增加光标 | Shift+Alt+拖动，或 Alt+单击 |
| 选中多行，在每行末尾插入光标 | Shift+Alt+I |
| 同时选中各行的末字符（跳过空行） | Shift+Alt+End |
| 在当前缓冲区查找、替换，可预览全部替换 | Ctrl+F、Ctrl+H。先选中文字可直接带入，包括多行 |
| 下一个、上一个匹配 | F3、Shift+F3 |
| 代码补全 | 输入时自动弹出，按 Tab 接受当前候选。↑/↓ 切换，Esc 关闭，Ctrl+Space 或 Edit → Trigger Suggest 再次打开 |
| 定义、引用、返回、前进 | F12、Shift+F12、Alt+←、Alt+→ |
| 下一个、上一个诊断 | F8、Shift+F8 |
| 问题分组和筛选 | Ctrl+Shift+M 或单击底栏 Problems |
| 追踪信号驱动、负载 | Alt+Shift+D、Alt+Shift+L 或在标识符上右击 |
| 查看驱动树、负载树 | 右击信号或打开 Edit，选 Show Driver Tree、Show Load Tree |
| 修改 VEdit 常用快捷键 | Edit → VEdit Keyboard Shortcuts… |
| 调整标签顺序或跨窗格移动 | 将文件标签拖到目标标签之前或之后 |
| 分屏编辑 | 拖到编辑区边缘，或右击标签选择 Split Right / Split Down。拖动分隔线调整大小 |
| 向右、向下分屏 | Ctrl+Alt+H、Ctrl+Shift+V |
| 切换窗格、关闭当前标签、合回单窗格 | F6、Ctrl+W、View → Single Editor Group |
| 隐藏或恢复左栏、底栏、右栏 | 菜单栏右上角的三个布局按钮 |
| 比较两个已打开的文件 | 右击文件标签 → Compare With… |

**Git 行历史** 在标准编辑器里选中一行中的文字，稍停即可看到最后修改该行的作者、本地时间、提交摘要和短哈希。也可以把鼠标停在光标所在行，或选中多行后逐行悬停。按 Esc 关闭提示。修改过的行会标明未保存或未提交。未保存的文件过大或改动过多时，先保存再查看。

**LSP 代码补全** 在标准编辑器中默认开启。输入标识符或当前语言服务声明的触发字符时，编辑器会用未保存的内容请求候选。例如，支持 RTL 补全的语言服务可以在模块实例的 `.` 后提示未连接的端口，在包名的 `::` 后提示成员。在 **VEdit · Editor → Suggestions** 中可分别关闭代码输入和触发字符的自动建议。没有可用的语言服务时仍可使用编辑器的单词建议。此功能无需启用 FIM。

**Problems** 按严重性和规则分组，默认跟随光标所在模块。可以固定范围，或改看文件、工程。没有可识别的模块边界时显示当前文件。点击问题、搜索命中或追踪结果会定位并高亮对应源码。

**Hierarchy** 的 Top 留空时显示全部。指定 Top 后显示对应模块和可达子模块。找不到时会提示并尝试显示完整树。

**Trace Drivers / Trace Loads** 会沿已确认的端口直连和简单连线赋值追到第一处逻辑。只有一个明确位置时直接跳转，按 Alt+← 返回。有多个候选或追踪结果不完整时会列出位置供选择。只有普通语言服务器时，追踪范围限于它明确标注的本文件读写位置。

**Hierarchy → Block** 打开模块原理图。默认适配器在端口、内部信号和直接实例合计超过 36 个时启用分组。双击带 **+** 的组逐级展开，**Fold** 收起所在组，**Overview** 回到全图。**Find** 可直接定位折叠的信号或实例，优先匹配完整名称。**Fan-In / Fan-Out** 按连线方向展开邻近组，**Clk/Rst** 切换已识别的时钟复位连线。右键子实例可打开该实例的原理图。

分组使用源码中的赋值和选择表达式等线索，实际连线由分析引擎提供。**Sampled links** 表示折叠部分只查询了部分信号，边上的 ×N 表示已合并的连接数。展开或定位目标可查询其具体连线。为保持局部视图可读，连续展开多组后最早的组可能自动收起。

**Show Driver Tree / Show Load Tree** 在 Schematic 中保留中间连线和各分支，双击节点可查看源码。默认分析适配器自动查找时最多展开 64 个实例，一次追踪最多处理 150 个节点、1000 条边，达到上限而未展开的结果会标为 partial。缺少原理图数据时显示可用的位置列表。

## ChipInsight 分析与违例审查

打开工程，点击工具栏 **ChipInsight**。右侧选择分析工具，点击 **Run analysis** 重新分析当前 Target。默认适配器通过独立进程调用 CI-VeriCore。需要本机安装的引擎时，可以在启动前设置 `VPLATFORM_VERICORE_BIN` 指向 `vericore-cli`。**Refresh** 只读取已有结果，也适用于仅提供报告的插件。

1. 在左侧 **Hierarchy** 选实例，右侧按严重性或规则查看数量。可搜索规则编号和名称。统计范围跟随工具、层级、文件和是否包含豁免的设置，计数在 RCA 折叠前计算。
2. 点击底部 **Findings** 的违例，VEdit 定位源码，右侧显示详细消息、信号、规则和位置。提供方支持时可打开逻辑锥或添加对象豁免。
3. 在 VEdit 编辑区右击 **Show File Findings in ChipInsight** 可查看当前文件的违例。点击 Findings 工具栏中的文件名可清除文件限制。

要接入内部或闭源工具，请参见[诊断提供方契约](./docs/architecture/01-contracts-and-protocols.md#chipinsight-接入约定)。多个提供方可同时展示结果，存在多个可运行引擎时需选择一个执行。

### CI-VeriCore 分析设置

选择 **CI-VeriCore RTL Lint → Settings…**。规则面板需要支持 [dev 版工作区协议](https://github.com/HaroldZ32/CI-VeriCore/blob/145c15cfd93a6fe5f779257f58efb1c671e60ad7/docs/LSP-AND-RPC-PROTOCOL.md) 的引擎。

- **Rules / Categories** 可按规则编号、类别或标签查找规则，设置开关和严重度。单条规则优先于类别，选择 **Inherit** 可移除对应覆盖。静态分析默认使用 `LINT_RTL_ENHANCED`，可切换为 `LINT_RTL`。选择 `LINT_FUNCTIONAL_RTL` 后，点击 **Run analysis** 对选中实例的模块或工程 Top 执行形式验证。
- **Checks** 可调整 L1 至 L4、逻辑深度、代码风格和黑盒。**Runtime** 的首次响应等待时间写入工程策略。插件默认立即获取任务号，显示当前阶段和耗时。延长首次等待时间只影响引擎何时返回任务号。建索引、全量 Lint 和策略重载均可超过 30 秒，旧版同步引擎也能等待完成。
- **Runtime** 的并行数、进度查询间隔、形式验证深度、内存和外部工具时限按工程保存在本机。默认并行数 0 表示自动选择，默认查询间隔 750 毫秒，形式验证工具默认时限 300 秒。
- **Review & save → Save & apply** 会预览并应用设置。工程策略写入当前目标指定的策略文件，未指定时写入工程根目录的 `.vericore.toml`。如果原先继承父目录策略，这会生成工程自己的配置。修改策略会重新生成 TOML，原有注释和排版会丢失。仅调整本机选项不会改写策略文件。手工编辑文件后可选 **Reload from disk** 重新载入。

## SVN 文本比较和合并

在 **Source Control** 中选中变更文件，查看基线与工作副本。也可以在历史中选择两个版本，再选择具体文件。历史版本只读。斜线区域用于对齐行，保存时不会写入文件。可写侧支持按块复制、直接编辑、撤销和保存。两个普通本地文件可以双向复制。

文本冲突使用左侧远端、中间结果、右侧本机的三栏布局。默认先合入无冲突修改，**From base** 可改为从共同基线开始。箭头接受该侧，× 拒绝该侧，**L + R** 和 **R + L** 按指定顺序保留双方。手动修改中间结果后，检查对应区块并点击 **Keep edit**。处理完所有区块后先 **Save result**，检查保存内容后再 **Mark resolved**。两步都不会提交到仓库。

合并草稿仅在本次会话内保留最近四个文件，输入版本或工作文件有变化时不会恢复旧草稿。SVN 比较支持总计不超过 8 MiB 的文本快照。二进制文件、树冲突、属性冲突需单独处理。

---

## 日志和通知

按 **Ctrl+Shift+U** 或选择 **View → Output** 打开底部只读日志。可以按插件来源、级别和关键词筛选，展开 **Details** 查看错误堆栈，或用 **Copy** 复制当前筛选结果。**Follow** 控制是否跟随最新输出。

右下角铃铛显示未读错误和警告的数量。点击事件会打开对应文件并定位到行列，点击 **Log** 会直接显示该条日志。缺少源码位置或文件已经移走时会定位到日志。**Mark all read** 保留历史，**Clear** 清空本机日志和通知。

工作台最多保留最近 1,000 条记录，跨重启恢复受本地存储容量限制。导出前请检查日志中的工程路径和第三方工具输出。

## 核心架构特性

* **引擎中立的 Cordis 微内核 + Dockview 多屏布局**：内核与 `@vplatform/contracts` 保持 **100% 引擎与厂商中立**；通过 `inject` 依赖拓扑与 `ctx.effect()` LIFO 逆序卸载实现零泄漏热插拔；通过 `Dockview` 原生支持多标签、分屏、折叠侧栏与多显示器 Popout 浮窗；通过声明式 `Profile` 按研发场景按需装配。
* **开箱即用自包含微端 + 全链路“真·零端口”**：内置薄 Chromium 纯渲染微端（0 Node.js 业务逻辑，支持 `VNC Crisp Mode`），前端内核与外部插件分别经 `app://workbench/` 与只读 `app://plugins/<id>/` 加载，通过 Chromium `MessagePort` → OS 匿名管道（`stdin/stdout` + 二进制 `fd 3/4`）→ 纯 Rust 宿主 `vplatform-host` → `0700` 私有 Unix Domain Socket 连接任意受管引擎侧车，**全机 0 个 TCP 监听端口**，彻底杜绝多人共享 VNC 服务器抢端口与越权风险，同时提供可选的 Tauri V2 壳与 SSH 远程传输。
* **高版本 Linux 私有运行时闭包 + 双环境隔离**：随包提供现代 `ld-linux` / `glibc` / `libstdc++` / X11 与 CJK 字体闭包，实现 **CentOS 7.9（`glibc 2.17` / `kernel 3.10`）与现代 Rocky 9 / Ubuntu 24.04 单包免 root、免 FUSE 通跑**；内置与第三方现代原生插件侧车运行于 `PlatformBundledEnv`，而内置终端、商业 EDA 工具（VCS / Verdi / SpyGlass）与宿主 Python/JVM 工具链运行于净化还原的 `HostCleanEnv`，互不污染。
* **一等离线外部插件扩展能力**：支持通过 `plugin.toml` + 标准 ESM（`web/index.mjs`）+ `importmap` 单例共享零重编扩展；支持 `$VP_ROOT/plugins/`、**企业共享只读 NFS 目录 `$VPLATFORM_PLUGIN_PATH`** 与 `~/.vplatform/plugins/` 三级离线发现，团队放一份插件包即可全组 VNC 自动生效。

---

## 双环插件生态矩阵（零特权公约）

### 第一环：内置核心插件（母工程 Monorepo · 随基础包分发 · 可卸载可替换）

| 插件包 | 承载能力 / 依托服务 | 核心职责 |
| :--- | :--- | :--- |
| **`plugin-workspace`** | `crates/vp-workspace` | 工业 `.f` / `-F` / `$VAR` 工程解析、多 Target 视图、`From filelist (N)` 外部 IP 组与生成/验证槽位 |
| **`plugin-vedit`** | 多语言 `ctx.lsp` 路由 | 极薄 Monaco 多语言编辑器，实现抽象 `ctx.editor`（分屏、CJK 精确双坐标、Inlay Hints、Diff 预览） |
| **`plugin-chipinsight`** | 中立 `ctx.diagnostics` / `ctx.waiver` | 百万级虚拟违例看板、Graph-RCA 根因折叠簇、对象级 Waiver 治理/晋升/审计与 SARIF 导出 |
| **`plugin-schematic`** | 中立 `ctx.schematic` + `ctx.sourcemap` | `elkjs` (Worker) + Canvas2D/`rbush` 按需逻辑锥原理图，双向源码定位与跨层跳上游源 |
| **`plugin-waveform`** | `crates/vp-wave`（`wellen` + WCP） | 复用 Surfer WCP 控制协议 + `wellen` 查值/LOD 视口流、私有 `.fsdb` 侧车槽与反例/失败自动定格 |
| **`plugin-vcs`** | `crates/vp-vcs` | 异步 **Git + Subversion (SVN)** 工作区与历史面板（读写分离白名单闸门、凭据无落盘） |
| **`plugin-search`** | `crates/vp-search` | RE2 线性复杂度全工程搜索与落盘前校验原子替换 |
| **`plugin-terminal`** | `portable-pty`（`HostCleanEnv`） | `xterm.js` 内置终端，强制恢复宿主纯净环境运行商业 EDA 工具 |
| **`plugin-ai-fixer`** | `crates/vp-fim` + 中立 `ctx.ai` | 消费中立根因簇与逻辑锥生成补丁，经注册的沙盒校验器验证后推送 Diff 审批 |
| **`vp-plugin-vericore`** | 独立进程 `CI-VeriCore`（LGPL-2.1） | **默认随包 SV/Verilog 分析引擎插件**：通过标准 `plugin.toml` + `[[daemons]]` 接入公开契约，不侵入内核、随时可替换或与他家引擎并存 |

### 第二环：独立外部扩展插件（独立仓库 · 离线即插即用 · NFS 共享投递）

| 独立插件包 | 定位 | 核心闭环能力 |
| :--- | :--- | :--- |
| **`vp-ext-scala-hdl`** | 上游硬件生成器（SpinalHDL / Chisel） | 离线 `sbt` / `mill` / `scala-cli` 一键生成 RTL 自动刷新工程；注册 `ctx.sourcemap` 解析 `// @[...]` 与 `// @ ... l<N>` 实现违例/原理图一键跳 `.scala` 源码；L0 零 JVM 降级与可选 L1 `metals` |
| **`vp-ext-cocotb`** | 下游设计自测（Python `cocotb 2.0`） | 直接复用 `TargetSnapshot` 免写 Makefile 跑 Verilator/VCS；`PlatformBundledEnv` 跑 `ruff` LSP、`HostCleanEnv` 跑仿真器 VPI；断言失败自动调 `ctx.waveform` 与 `ctx.schematic` 定格报错拍 |
| *其他生态/企业私有插件* | 第三方或内部定制 | 如 `vp-ext-spyglass`、`vp-ext-verilator`、`vp-ext-fsdb`（Synopsys NPI 私有侧车）、`vp-ext-lsf` 等 |

---

## 架构与规划文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| **[00 · 总体系统架构蓝图](./docs/architecture/00-system-blueprint.md)** | 引擎中立微内核与双环生态、零端口自包含微端拓扑、高版本私有运行时与双环境隔离、Monorepo 目录及 5 条防退化门禁 |
| **[01 · 核心契约与跨进程协议规范](./docs/architecture/01-contracts-and-protocols.md)** | 100% 引擎中立的 Contract 0–7（双通道传输、通用 `ctx.daemon`、`TargetSnapshot`、双坐标系与多语言 `ctx.lsp`、`ctx.sourcemap`、中立诊断/Waiver/原理图/WCP 波形、受管任务树与 AI 沙盒校验） |
| **[02 · 插件扩展公约与外部插件规范](./docs/architecture/02-plugin-extension-spec.md)** | `plugin.toml` 标准清单 Schema、零端口离线 `app://plugins/` + NFS 共享发现与隔离机制、以及 `vp-plugin-vericore` / `vp-ext-scala-hdl` / `vp-ext-cocotb` 三大标杆接入样板 |
| **[03 · 实施路线图、老 VEdit 提纯与门禁规范](./docs/architecture/03-roadmap-and-migration-plan.md)** | 老 `VEdit` 4 个纯 Rust crate 无损提纯方案、M0–M4 五阶段实施计划（含 M4 独立外部插件生态验证）与 7 条工程质量门禁 |

---

## 许可协议

本项目自身代码采用 **MIT License**，详见 [LICENSE](./LICENSE)。外部独立进程引擎（如 `CI-VeriCore`）、独立扩展插件及随包第三方运行时组件各自保留其原许可协议，并通过 OS 进程边界严格隔离。
