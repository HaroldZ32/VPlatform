# Milestone 1 (`VPlatform`) Acceptance Criteria Matrix

- **Frozen Integration Tree (`dev`)**: `608bd1c`
- **Verification Timestamp (UTC)**: `2026-12-10T03:45:00Z`
- **Unified Gate Command**: `CARGO_NET_OFFLINE=true bash scripts/gates.sh --job all`
- **External Engine E2E Command**: `VPLATFORM_VERICORE_BIN=<external-vericore-cli> node --test shells/micro-client/tests/micro_client_e2e.test.mjs`
- **Dual-Host Container Command**: `bash packaging/runtime/hostmatrix.sh`

## Merged Pull Requests in Milestone 1

| PR | Merge Commit | Task ID | Scope |
|---|---|---|---|
| PR #2 | `c98cdf1` | **M1-T1** | `crates/vp-workspace`, `host/workspace.*` RPCs, `packages/plugin-workspace` |
| PR #3 | `a6a0506` | **M1-T2** | `host/fs.*` & `host/tool.resolve`, `packages/plugin-vedit`, replaceable MIT `plugins/vp-plugin-vericore` |
| PR #4 | `188ade5` | **M1-T3** | Multi-provider pagination in `packages/kernel`, `packages/plugin-chipinsight` (100k virtual table, hierarchy tree, waivers, SARIF 2.1.0) |
| PR #5 | `608bd1c` | **M1-T4** | `crates/vp-search`, `crates/vp-vcs`, `crates/vp-fim`, `HostCleanEnv` POSIX PTY (`libc`-only), `plugin-search`, `plugin-vcs`, `plugin-terminal`, `plugin-fim` |

## Acceptance Criteria Verification Matrix

| AC ID | Requirement | Observed Verification Result | Status |
|---|---|---|---|
| **M1-T1-AC** | **Workspace & Filelist (`vp-workspace` + `plugin-workspace`)** — `-f`/`-F` relative resolution, `$VAR`/`${}`/`$()`/`$$`/`~/` expansion, 16-level cycle guard, multi-Target, `generators[]`/`verification[]` slots, provenance & secret redaction, external IP grouping | `cargo nextest` (`vp-workspace`, `workspace_e2e`), `plugin-workspace` 3/3 unit tests, `micro_client_e2e` M1-T1 0-port E2E (23.4ms) | **PASS** |
| **M1-T2-AC1** | **Multi-Language Zero-Privilege Editor (`plugin-vedit`) & CJK Precision** — Multi-LSP routing (`ctx.lsp`), 50ms large-file `didChange` debounce with immediate trigger flush, 1-based UTF-8 <-> 0-based UTF-16 CJK 0-offset jump, atomic permission-preserving save | `plugin-vedit` unit tests, `fs_and_tool_e2e`, `micro_client_e2e` no-engine-plugin startup & CJK E2E (19.4ms) | **PASS** |
| **M1-T2-AC2** | **Replaceable Engine Plugin & Graceful Degradation (`vp-plugin-vericore`)** — Zero engine hardcoding in neutral layers; workbench boots cleanly without engine plugin; external `vericore-cli` attaches over `0700` Unix Domain Socket (`tcp_listeners=0`) | `boundaries` audit (6 negative controls rejected, 0 engine-neutrality leaks); `micro_client_e2e` dynamic `$VPLATFORM_PLUGIN_PATH` live external engine E2E (514.2ms, 0 TCP ports, clean unmount) | **PASS** |
| **M1-T3-AC** | **Engine-Neutral Diagnostics, 100k Virtual Table, Object Waivers & SARIF 2.1.0 (`plugin-chipinsight`)** — 100k-row virtual scrolling (< 30ms for 120 scroll frames), contiguous severity filter index, module hierarchy tree with rolled-up counts, waiver add/remove/promote/audit syncing `plugin-vedit` squiggles & `plugin-workspace` dots via `analysis/revisionChanged` | `plugin-chipinsight` unit & 100k benchmark tests, `micro_client_e2e` M1-T3 3-plugin lockstep E2E (83.5ms) | **PASS** |
| **M1-T4-AC1** | **Project Search & Pre-Write Verified Replace (`vp-search` + `plugin-search`)** — Linear-time RE2 regex, CJK byte+char columns, folder walk UNION filelist, dry-run & atomic permission-preserving replace, single-pass non-empty regex matching | `vp-search` 3/3 tests, `dev_suite_e2e`, `plugin-search` unit tests, `micro_client_e2e` M1-T4 E2E | **PASS** |
| **M1-T4-AC2** | **Dual-Backend Git + SVN (`vp-vcs` + `plugin-vcs`)** — Pure Rust (no libgit2), disjoint read/write allowlists, `git checkout <branch> --` disambiguation, NUL-delimited unquoted CJK status/diff, irreversible confirmation gate (`GitDiscard`, `SvnRevert`), pure child-env credentials | `vp-vcs` 4/4 tests (real Git repo + CJK `中文模块.sv` + SVN gate), `dev_suite_e2e`, `plugin-vcs` unit tests | **PASS** |
| **M1-T4-AC3** | **POSIX PTY Terminal under Mandatory `HostCleanEnv` (`plugin-terminal`)** — Pure `libc.so.6` PTY (zero `libutil`), `TIOCSWINSZ` resize (`stty size`), zero-copy `fd 3/4` binary stream, restores `VP_ORIG_LD_LIBRARY_PATH` and strips `VP_RUNTIME_ROOT` | `dev_suite_e2e` (`/dev/pts/*`, `40 120`, zero runtime LD leak), `plugin-terminal` unit tests, `micro_client_e2e` M1-T4 binary-pipe PTY E2E, `ldd-closure` OK | **PASS** |
| **M1-T4-AC4** | **Default-OFF Zero-OpenSSL FIM (`vp-fim` + `plugin-fim`)** — Default-OFF (0 threads / 0 network), `ureq + rustls` (0 OpenSSL), redacted `ApiKey`, non-blocking background HTTP dispatch so `host/ping` overtakes slow 450ms FIM calls | `vp-fim` unit tests, `dev_suite_e2e` concurrent latency test, `plugin-fim` unit tests, `cargo-deny` (`advisories ok, bans ok, licenses ok`) | **PASS** |
| **M1-INV-1** | **Zero-Port & Process-Tree Cleanup** — 0 listening TCP sockets on `vplatform-host` and supervised daemons; `stdin EOF` cascade `killpg` cleanup | `zero-port-e2e` (`zero_port_e2e` + 8/8 `micro-client` tests) & `verify-runtime.sh` Proof 2 (`tcp_listeners=0`) | **PASS** |
| **M1-INV-2** | **Dual-Host Portable Runtime Matrix (`centos:7 glibc 2.17` + `ubuntu:24.04 glibc 2.39`)** — Non-root (`uid=1000`), `--network=none`, read-only `/opt/vplatform:ro`, private `ld-linux-x86-64.so.2` + `libc.so.6`, `HostCleanEnv` sentinel restoration | `packaging/runtime/build.sh` + `verify-runtime.sh` (4/4 PASS) + `hostmatrix.sh` (`centos:7` `HOSTMATRIX_PASS=1`, `ubuntu:24.04` `HOSTMATRIX_PASS=1`, `plugins_active=1`, `tcp_listeners=0`) | **PASS** |

## Portable Runtime Artifact Checksums (`dev @ 608bd1c`)

```text
183f6def5a5652e9975e322415f0ad3fab122d15eeb4144e7b347a96aad2cd25  vplatform-0.1.0-linux-x86_64.tar.zst
742be53e477e08f5ab41edec18337517c8e15e8f7cdffb4e3c2160f28e7a2a6b  vplatform-sdk-0.1.0.tar.gz
```
