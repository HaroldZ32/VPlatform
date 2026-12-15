# Milestone 1 (`v0.1` Core Workbench MVP) Acceptance Evidence

- **Milestone**: Milestone 1 (M1-T1 through M1-T4)
- **Frozen Target Commit (`dev`)**: `608bd1c` (`Merge pull request #5 from HaroldZ32/feat/m1-dev-suite`)
- **Verification Timestamp (UTC)**: `2026-12-10T03:45:00Z`
- **Included Pull Requests**:
  - PR #2 (`c98cdf1`): **M1-T1** — `crates/vp-workspace` + `packages/plugin-workspace`
  - PR #3 (`a6a0506`): **M1-T2** — `packages/plugin-vedit` + replaceable `plugins/vp-plugin-vericore`
  - PR #4 (`188ade5`): **M1-T3** — `packages/plugin-chipinsight` (100k virtualized findings, hierarchy, object waivers, SARIF 2.1.0)
  - PR #5 (`608bd1c`): **M1-T4** — `crates/vp-search`, `crates/vp-vcs`, `crates/vp-fim`, `HostCleanEnv` POSIX PTY, `plugin-search`, `plugin-vcs`, `plugin-terminal`, `plugin-fim`

## Contents

- [AC-MATRIX.md](./AC-MATRIX.md): Full acceptance criteria matrix covering M1-T1..M1-T4, architecture/license/zero-port invariants, live external engine integration, and CentOS 7 (`glibc 2.17`) + Ubuntu 24.04 (`glibc 2.39`) Docker container matrix verification.

## Clean-Room & Immutability Policy

Per `AGENT.md` §7–§8 and `docs/architecture/03-roadmap-and-migration-plan.md` §3 #7, this directory is an immutable milestone record containing clean-room synthetic test metrics only (zero secrets, zero customer RTL, zero proprietary `.lib`/`.libdb` files, zero closed-source or LGPL binaries).
