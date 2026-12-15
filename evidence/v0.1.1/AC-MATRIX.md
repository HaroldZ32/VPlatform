# VPlatform 0.1.1 发布验收

验收对象为 `release/v0.1.1` 上的 `b3643df20ed2ee9f60927bb7c2f2fc4c42aa50ed`，基于 `dev` 合入 #29 后的 `eb64b99f29ef0f769dcbf538c6f5301f8bd110c8`。本地验收于 2026-12-15 09:42 UTC 开始。[命令与输出摘录](./verification.log) 包含提交、文件树和运行时间。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 工作区版本和依赖锁 | `cargo check --workspace --all-targets` | 通过。根清单与七个工作区 crate 均为 0.1.1 |
| 最低 Rust 版本 | `cargo +1.90.0 check --locked --workspace --all-targets` | 通过 |
| 完整门禁 | `GITHUB_BASE_REF=main bash scripts/gates.sh --job all` | 通过。含格式、提交规范、许可与公告、架构、Clippy、构建及动态链接检查 |
| 自动化测试 | 完整门禁内的 nextest、TypeScript 和零端口测试 | Rust 91 项、TypeScript 163 项通过。微客户端含端到端的 24 项通过，其中包含部分单元测试 |
| 便携桌面和 SDK | 完整门禁内的 runtime-pack | SHA-256、离线 SDK、五文件描述符通信、环境隔离和桌面启动通过。两种桌面环境均能打开 GTK 对话框 |
| 双系统验证 | `bash packaging/runtime/hostmatrix.sh` | CentOS 7（glibc 2.17）和 Ubuntu 24.04（glibc 2.39）均通过 |

本地验收在 Ubuntu 26.04 x86_64 完成。正式发布流程在 Ubuntu 24.04 从标签重新构建并验收。下载校验请使用同一 GitHub Release 附带的 `SHA256SUMS`。
