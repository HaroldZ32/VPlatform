# Milestone 2 (`VPlatform`) Acceptance Criteria Matrix

- **Frozen Integration Tree (`dev`)**: `ed10ef0`
- **Verification Timestamp (UTC)**: `2026-12-10T05:35:00Z`
- **Unified Gate Command**: `CARGO_NET_OFFLINE=true bash scripts/gates.sh --job all`
- **External Engine E2E Command**: `VPLATFORM_VERICORE_BIN=<external-vericore-cli> node --test shells/micro-client/tests/micro_client_e2e.test.mjs`
- **Dual-Host Container Command**: `bash packaging/runtime/hostmatrix.sh`

## Merged Pull Requests in Milestone 2

| PR | Merge Commit | Task ID | Scope |
|---|---|---|---|
| PR #7 | `b10b17f` | **M2-T1** | `SchematicService` extensions (`packages/contracts`, `packages/kernel`), `packages/plugin-schematic` (pure-MIT anchored layered layout + orthogonal bypass routing + STR R-tree + 0 FPS idle Canvas2D + `CombLoop` + `ctx.sourcemap`) |
| PR #8 | `c40e2c6` | **M2-T2** | Graph-RCA `cluster_id` folding in `packages/plugin-chipinsight`, NFS-safe zero-inotify `.libdb`/constraint/filelist hot-reload (`crates/vp-workspace`, `vplatform-host`, `packages/plugin-workspace`), anchored incremental cone refresh in `packages/plugin-schematic` |
| PR #9 | `ed10ef0` | **M2-T3** | Zero-privilege `packages/plugin-ai-fixer` (sandbox verification via `ctx.ai.verifyCandidatePatch`, `PatchVerificationBadge` gating, stale-snapshot protection in `plugin-ai-fixer` + `plugin-vedit`, zero-port JSON-RPC 2.0 MCP bridge) |

## Acceptance Criteria Verification Matrix

| AC ID | Requirement | Observed Verification Result | Status |
|---|---|---|---|
| **M2-T1-AC1** | **On-Demand Logic Cone Layout Performance (< 80ms for 100 nodes) & Zero Overlap** — Pure-MIT zero-copyleft layered layout + orthogonal obstacle-avoiding channel router consuming neutral `SchematicDataProvider` | `plugin-schematic` 9/9 unit tests: 100-node cone layout completed in **8.55ms** (< 80ms AC) with 0 overlapping nodes and clean obstacle-avoiding bypass lanes (`A -> C` around `B`) | **PASS** |
| **M2-T1-AC2** | **Anchored Incremental Expansion, `CombLoop` Highlighting & 0 FPS VNC Idle** — Fan-in/fan-out preserves 0-px anchor drift on surviving nodes; Tarjan SCC excludes `seq_flop` registered feedback; strict 0 FPS idle Canvas2D + `ctx.sourcemap` upstream jump | `plugin-schematic` unit tests (0-px anchor drift, `seq_flop` regression, live value async race regression, strict 0 FPS idle), `micro_client_e2e` M2-T1 E2E (18.1ms) | **PASS** |
| **M2-T2-AC1** | **Graph-RCA Root-Cause Folding (`plugin-chipinsight`)** — Fold derived findings under root cause via `cluster_id`, one-click expand/collapse per cluster & toolbar fold/expand all without breaking 100k virtual scrolling | `plugin-chipinsight` 8/8 unit tests (100k table 16.1ms + M2-T2 Graph-RCA folding 3.5ms), `micro_client_e2e` M2-T2 E2E (64.3ms) | **PASS** |
| **M2-T2-AC2** | **NFS-Safe `.libdb`/Constraint/Filelist Hot-Reload & Anchored Cone Refresh** — Zero-inotify fingerprint polling across `.libdb`, `.sgdc`/`.sdc`, policy/waiver, `vplatform.toml`, and nested/missing filelists; broadcasts `workspace/assetsReloaded` & `workspace/snapshotChanged` and refreshes active logic cones with 0-px drift on surviving nodes | `vp-workspace` + `vplatform-host` `cargo nextest`, `plugin-schematic` revision-refresh regression test, `micro_client_e2e` M2-T2 E2E (`flopAfter.x == flopBefore.x`, `flopAfter.y == flopBefore.y`) | **PASS** |
| **M2-T3-AC1** | **Engine-Neutral Sandbox Patch Harness (`plugin-ai-fixer`)** — Context packing (`diagnostics` + RCA cluster + local cone + `sourcemap`), offline deterministic RTL structural fixers, in-memory `ctx.ai.verifyCandidatePatch` gating (`passed && newErrorCount === 0`), `PatchVerificationBadge` in `ctx.editor.previewPatchDiff`, stale-snapshot rejection | `plugin-ai-fixer` 4/4 unit tests (inline `begin`, single-line `always_comb`, unbraced inner `begin`, stale-source rejection during verify & preview), `micro_client_e2e` M2-T3 E2E (17.6ms) | **PASS** |
| **M2-T3-AC2** | **Zero-Port MCP Introspection Bridge (`McpBridgeServer`)** — JSON-RPC 2.0 in-process / stdio-frameable MCP server (`initialize`, `notifications/*`, `ping`, `tools/list`, `tools/call` across 6 neutral tools) with strictly 0 TCP listening ports | `plugin-ai-fixer` unit tests + `micro_client_e2e` M2-T3 E2E (`tools/list` = 6 tools, `vplatform_get_logic_cone`, `vplatform_workspace_snapshot`, `vplatform_verify_candidate_patch`, `tcp_listeners=0`) | **PASS** |
| **M2-INV-1** | **Architecture Boundaries, Zero-Privilege Isolation & Permissive Licensing** — Zero DAG violations, zero engine-neutrality leaks across 11 `packages/*` + 6 `crates/*`, zero GPL/LGPL/EPL dependencies | `boundaries` audit (6 negative controls rejected, 0 DAG violations, 0 engine-neutrality leaks), `cargo-deny` (`advisories ok, bans ok, licenses ok`), `ldd-closure` OK | **PASS** |
| **M2-INV-2** | **Live External Engine & Zero-Port Full-Stack Regression** — External `vericore-cli` attaches over `0700` UDS with `tcp_listeners=0` and clean unmount; all 11 micro-client & 9 live E2E tests pass | `zero-port-e2e` (11/11 PASS, 478ms) + live external `CI-VeriCore` E2E (9/9 PASS, 982ms, `tcp_listeners=0`) | **PASS** |
| **M2-INV-3** | **Dual-Host Portable Runtime Matrix (`centos:7 glibc 2.17` + `ubuntu:24.04 glibc 2.39`)** — Non-root (`uid=1000`), `--network=none`, read-only `/opt/vplatform:ro`, private `ld-linux-x86-64.so.2` + `libc.so.6`, `HostCleanEnv` sentinel restoration | `packaging/runtime/build.sh` + `verify-runtime.sh` (4/4 PASS) + `hostmatrix.sh` (`centos:7` `HOSTMATRIX_PASS=1`, `ubuntu:24.04` `HOSTMATRIX_PASS=1`, `plugins_active=1`, `tcp_listeners=0`) | **PASS** |

## Portable Runtime Artifact Checksums (`dev @ ed10ef0`)

```text
2eb8e4ab0ca756e5cd9da38513b9568915fc220165609a6f7de201fead119a94  vplatform-0.1.0-linux-x86_64.tar.zst
0cfed6dd2a1182a5e3442287d12d75e4050205eef5776f7f48030abe7e7a9b30  vplatform-sdk-0.1.0.tar.gz
```
