# Milestone 2 (`v0.2` On-Demand Schematic, Graph-RCA & Verified AI Fixer) Acceptance Evidence

- **Milestone**: Milestone 2 (M2-T1 through M2-T3)
- **Frozen Target Commit (`dev`)**: `ed10ef0` (`Merge pull request #9 from HaroldZ32/feat/m2-ai-fixer`)
- **Verification Timestamp (UTC)**: `2026-12-10T05:35:00Z`
- **Included Pull Requests**:
  - PR #7 (`b10b17f`): **M2-T1** — `packages/plugin-schematic` (pure-MIT anchored Sugiyama layered layout + orthogonal channel router, STR 2D R-tree, strict 0 FPS idle Canvas2D + VNC Crisp Mode, Tarjan `CombLoop` highlighting, `ctx.sourcemap` upstream jump)
  - PR #8 (`c40e2c6`): **M2-T2** — Graph-RCA `cluster_id` folding in `packages/plugin-chipinsight` + NFS-safe zero-inotify `.libdb`/constraint/filelist hot-reload in `crates/vp-workspace` / `vplatform-host` / `packages/plugin-workspace` + anchored incremental logic-cone refresh in `packages/plugin-schematic`
  - PR #9 (`ed10ef0`): **M2-T3** — `packages/plugin-ai-fixer` (zero-privilege sandbox-verified RTL patch harness with `PatchVerificationBadge` gating, stale-snapshot protection, offline deterministic RTL fixers, and zero-port JSON-RPC 2.0 MCP tool bridge)

## Contents

- [AC-MATRIX.md](./AC-MATRIX.md): Full acceptance criteria matrix covering M2-T1..M2-T3, architecture/license/zero-port invariants, live external engine integration, and CentOS 7 (`glibc 2.17`) + Ubuntu 24.04 (`glibc 2.39`) Docker container matrix verification.

## Clean-Room & Immutability Policy

Per `AGENT.md` §7–§8 and `docs/architecture/03-roadmap-and-migration-plan.md` §3 #7, this directory is an immutable milestone record containing clean-room synthetic test metrics only (zero secrets, zero customer RTL, zero proprietary `.lib`/`.libdb` files, zero closed-source or LGPL binaries).
