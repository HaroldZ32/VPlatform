# 分支、提交与发版（Releasing Guide）

本项目采用 **分支推进 + PR 合入**：`dev` 是永久集成分支，日常改动通过短生命周期的 `feat/`、`fix/`、`chore/`、`docs/` 分支以 **PR** 合入 `dev`；发版时从 `dev` 切出 `release/<ver>`，完成冻结、全门禁验证、私有运行时打包与证据留档后通过 PR 合入 `main`，并在 `main` 上打 annotated tag 触发 GitHub Actions 自动发版。

已发布的历史**永不重写**。

---

## 1. 为什么是 `dev` + `release/<ver>` + `main`

- **`main` 只放已发布的内容**：`main` 上每个合并提交都对应一次发版或一个 SemVer tag，发布线始终可对照产物、可精确回滚。
- **`dev` 承担日常集成**：多条 `feat/`、`fix/`、`chore/` 分支先在 `dev` 汇合、跑完并行 CI 门禁，未冻结的中间状态不会被带入 `main`。
- **发版走 `release/<ver>`**：从 `dev` 切出后只做“版本冻结 + 全门禁复核 + 运行时打包验证 + 证据签核”，pre-release 修正留在 release 分支内，不夹带 `dev` 上仍在推进的新开发。
- **发布产物绝不进 Git**（见第 5 节）：百 MB 级便携运行时压缩包进 Git 会让仓库体积失控，所有发布制品通过 GitHub Release 附件分发，并配套 `SHA256SUMS`。
- **回滚直接**：在 `main` 上按 tag 执行 `git revert` 或切出热修发一个 PATCH，无需在复杂分支图里猜落点。

---

## 2. 分支规范

| 分支 | 用途 | 生命期 |
| :--- | :--- | :---: |
| `main` | **发布线**：仅接收 `release/<ver>` 的 PR 合并；每个合并对应一次正式发版 | 永久 |
| `dev` | **集成分支**：所有日常 PR 的合入目标；发版时从此处切出 `release/<ver>` | 永久 |
| `feat/<slug>` | 新功能 | 短（合入 `dev` 即删） |
| `fix/<slug>` | 缺陷修复 | 短（合入 `dev` 即删） |
| `chore/<slug>` | 工程、依赖、门禁与构建 | 短（合入 `dev` 即删） |
| `docs/<slug>` | 架构、契约与用户文档 | 短（合入 `dev` 即删） |
| `release/<ver>` | 冻结、全门禁验证、打包与打 tag 准备 | 短（合入 `main` 即删） |

日常开发流程（从 `dev` 拉分支，PR 合回 `dev`，**允许 merge commit**）：

```sh
git switch dev && git pull --ff-only
git switch -c feat/my-feature
# ... 开发、显式路径 git add、Conventional Commit、本地跑 scripts/gates.sh ...
git push -u origin feat/my-feature
gh pr create --base dev --head feat/my-feature
gh pr merge <n> --merge
git switch dev && git pull --ff-only
git branch -d feat/my-feature
```

**严格禁止**：直接向 `main` 或 `dev` 提交、`git add -A`、`git commit -a`、`git push --force`，以及对已发布历史执行 `git rebase` 或 `git commit --amend`。

---

## 3. 提交信息规范（Conventional Commits）

格式：`<type>(<scope>): <summary>`

- `type`：`feat` / `fix` / `perf` / `refactor` / `test` / `docs` / `build` / `ci` / `chore`
- `scope`：crate、package 或子系统名，例如 `architecture`、`workspace`、`protocol`、`host`、`contracts`、`kernel`、`micro-client`、`packaging`、`ci`
- `summary`：一句话、祈使语气、不超过约 72 字符；正文可补充“为什么”与证据路径

示例：

```text
docs(architecture): establish engine-neutral blueprint, contracts, plugin spec, and releasing guide
chore(workspace): add AGENT.md, monorepo manifests, cargo-deny, gates, and GitHub Actions CI/release workflows
feat(host): implement zero-port dual-channel protocol, plugin loader, daemon supervisor, and dual-env runner
feat(kernel): implement Cordis micro-kernel, engine-neutral contracts, Dockview layout, and zero-port micro-client shell
feat(packaging): add high-version Linux private runtime bundler and dual-env isolation verifier
```

一个提交只做一件事；CI 的 `static-lint` 门禁会自动校验 `dev..HEAD` 内所有非合并提交的主题行格式。

---

## 4. 版本号（SemVer）与 Tag 触发自动发版

- 采用 `MAJOR.MINOR.PATCH`；首个里程碑版本为 **`v0.1.0`**（0.x 表示外部插件 SDK 仍在快速迭代）。
- `Cargo.toml`（`[workspace.package].version`）与根目录 `package.json`（`version`）必须保持版本一致；`.github/workflows/release.yml` 在构建前会**强制校验 Tag 版本号与两份清单完全相等**。
- 预发布使用 `-rc.N` 后缀（例如 `v0.1.0-rc.1`）。插件清单中的稳定版范围按 RC 对应的 `X.Y.Z` 判定，显式预发布范围仍遵循 Cargo SemVer 的预发布规则。SDK 的 `validate`、`pack` 和 `unpack` 默认以该 SDK 的发布版本校验，可用 `--host-version` 指定另一宿主版本。
- `vplatform-host` 和它依赖的 `vp-wave` 通过便携发布包交付，Cargo 清单声明 `publish = false`，内部依赖使用工作区路径。调整版本后运行 `cargo check --workspace --all-targets` 更新 `Cargo.lock`，再用 `cargo +1.90.0 check --locked --workspace --all-targets` 验证最低工具链。
- 发布 SDK 的两份 `package.json` 在打包时同步为工作区版本。`vp-plugin --version` 和 `create-vp-plugin --version` 均从本地输出 SDK 版本。离线脚手架构建需 Node.js 22.13.0 或更新版本。
- Tag 打在 `main` 上（`release/<ver>` 合入 `main` 之后），必须为 **annotated tag**：

```sh
git switch main && git pull --ff-only
git tag -a v0.1.0 -m "VPlatform 0.1.0 — Engine-neutral EDA plugin workbench foundation"
git push origin v0.1.0
```

推送 `v*` tag 后，`.github/workflows/release.yml` 自动运行全量门禁、打包、干净环境验收并发布 GitHub Release；在正式打 tag 前，也可以通过 `workflow_dispatch` 开启 `dry_run: true` 在 `release/<ver>` 分支演练整条发布流水线。

---

## 5. 发布产物（GitHub Release 附件，不进 Git）

每次正式发版自动产出并上传以下交付物与校验文件：

| 附件 | 说明 |
| :--- | :--- |
| `vplatform-<ver>-linux-x86_64.tar.zst` | 免 FUSE 可重定位桌面包，含固定版本的 Electron 及其许可声明、独立 GUI 库、私有运行时、Rust 宿主和扩展槽。解压后运行 `./vplatform` 启动工作台。 |
| `vplatform-sdk-<ver>.tar.gz` | 独立外部插件开发 SDK 包（`@vplatform/contracts` 编译产物与清单类型，供独立外部插件仓离线消费） |
| `SHA256SUMS` | 全部发布包及关键二进制的 SHA-256 校验清单 |

**产物绝不提交到 Git**（`.gitignore` 已屏蔽 `packaging/runtime/out/`、`*.tar.zst`、`*.tar.gz`、`*.AppImage`）。

在 Ubuntu 24.04 构建机上按发布工作流准备 GTK、NSS、X11 等 GUI 运行库及 Xvfb 后，运行以下命令。默认打包会下载 `scripts/versions.env` 固定的 Electron ZIP，并在解压前检查 SHA-256。离线构建可传 `--electron-archive /path/to/electron.zip` 使用同一校验。桌面验收从最终归档重新解压并启动工作台。

```sh
bash packaging/runtime/build.sh
bash packaging/runtime/verify-runtime.sh
bash packaging/runtime/verify-desktop.sh
```

用 `bash packaging/runtime/build.sh --headless` 可单独生成 `vplatform-<ver>-headless-linux-x86_64.tar.zst` 和 `SHA256SUMS-headless`。解压后运行 `./vplatform --headless` 或 `./vplatform serve --stdio-mux`。

---

## 6. 发布前检查单

1. `git switch dev && git pull --ff-only`，确认工作区干净。
2. 切出冻结分支 `git switch -c release/v<ver>`，该分支只做版本号同步、门禁验证与打包，**不夹带新功能**。
3. 同步更新 `Cargo.toml` 与 `package.json` 中的版本号，确保与目标 `<ver>` 一致。
4. 运行统一全门禁 `bash scripts/gates.sh --job all` 全绿（覆盖格式、Commitlint、`cargo-deny` 许可红线、引擎中立与边界负控、Clippy、Rust/TS 测试、零端口 E2E、`ldd` 闭包、高版本私有运行时 `/proc/<pid>/maps` 与 `HostCleanEnv` 净化验证）。
5. 确认文档与行为一致：`README.md`、`AGENT.md`、`THIRD_PARTY_NOTICES.md`、`docs/architecture/00..03-*.md`；将不可变验收证据固化至 `evidence/v<ver>/AC-MATRIX.md`（带时间戳与提交 SHA，严禁复用旧绿灯）。
6. 通过 PR 将 `release/v<ver>` 合入 `main`（merge commit），在 `main` 打 annotated tag `v<ver>` 并推送触发 `release.yml` 自动发布。
7. 若发版期间 `dev` 有新提交，将 `main` 合并回 `dev` 保持双线同步。

---

## 7. 热修（Hotfix）

从最近的发布 tag 拉出修复分支，PATCH 递增；验证通过后先合入 `dev`，再按第 6 节走 `release/<ver>` 合入 `main` 并打新 tag：

```sh
git switch -c fix/hotfix-slug v0.1.0
# ... 修复 + 回归测试 + gates.sh ...
git push -u origin fix/hotfix-slug
gh pr create --base dev --head fix/hotfix-slug
# 合入 dev 后走 release/v0.1.1 -> main -> tag v0.1.1
```

---

## 8. 历史纪律

- **永不重写已发布的历史**：对已推送的分支与 tag 严禁 `amend`、`rebase`、`force-push`。
- 提交信息小瑕疵通过后续提交或文档更正，不以重写历史为代价。
