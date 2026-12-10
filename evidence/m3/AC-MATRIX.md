# Milestone 3 (`VPlatform`) Acceptance Criteria Matrix

- **Frozen Integration Tree (`dev`)**: `580081d`
- **Verification Timestamp (UTC)**: `2026-12-10T06:47:30Z`
- **Unified Gate Command**: `CARGO_NET_OFFLINE=true bash scripts/gates.sh --job all`
- **External Engine E2E Command**: `VPLATFORM_VERICORE_BIN=<external-vericore-cli> node --test shells/micro-client/tests/micro_client_e2e.test.mjs`
- **Dual-Host Container Command**: `bash packaging/runtime/hostmatrix.sh`

## Merged Pull Requests in Milestone 3

| PR | Merge Commit | Task ID | Scope |
|---|---|---|---|
| PR #11 | `be62361` | **M3-T1** | `crates/vp-wave` (`wellen 0.19.3` VCD/FST/GHW lazy indexing, exact `u128` femtosecond comparison, multi-delta-cycle `0->X->1` + incoming `X/Z` recovery LOD, `< 32KB` `VPW1` binary stream, open `WaveformBackend` subprocess protocol for proprietary `.fsdb` sidecars) + `host/wave.*` RPCs over `fd 4` |
| PR #12 | `83257c3` | **M3-T2** | `WaveformService` extensions (`packages/contracts`, `packages/kernel`), zero-privilege `packages/plugin-waveform` (`VPW1` decoder, `ScopePrefixMapper`, zero-port Surfer WCP bridge with recursive paginated `add_scope`, strict 0 FPS Canvas2D, 3-window back-annotation into `VEdit` + `Schematic`, `openCounterexampleOrFailureTrace`) |
| PR #13 | `580081d` | **M3-T3** | Single-stdio multiplexed wire framing (`MuxFrame` + `vplatform-host serve --stdio-mux`), zero-port `RemoteSshTunnelTransport` (with spawn error handling), and lightweight Tauri V2 desktop shell (`shells/tauri` with `TauriChannelTransport`, `tauri_entry.mjs` pre-bootstrap wiring, and bounded graceful host `killpg` shutdown) |

## Acceptance Criteria Verification Matrix

| AC ID | Requirement | Observed Verification Result | Status |
|---|---|---|---|
| **M3-T1-AC1** | **Pure-Rust `wellen` Waveform Data Plane & `< 32KB` Binary LOD** — Lazy on-demand VCD/FST/GHW indexing, exact sub-ps (`u128` fs) cursor queries, 4-state `X`/`Z` bit-slice extraction, multi-delta-cycle LOD preservation, `< 32KB` `VPW1` binary frames over `fd 4` | `vp-wave` + `vp-protocol` + `vplatform-host` `cargo nextest` **28/28 PASS** (0.597s), `micro_client_e2e` M3-T1 5-FD E2E (**8.37ms**, `< 32KB` `VPW1` payload over OS `fd 4`, `tcp_listeners=0`) | **PASS** |
| **M3-T1-AC2** | **Open `WaveformBackend` Extension Protocol (`HostCleanEnv`)** — Engine-neutral JSON-line subprocess slot allowing proprietary `.fsdb` sidecars to attach cleanly under `HostCleanEnv` without touching GPL/proprietary libs | `vp-wave` mock external backend unit & integration tests PASS; `cargo-deny` (`advisories ok, bans ok, licenses ok`), `ldd-closure` OK (9 minimal shared libs, 0 OpenSSL/GPL) | **PASS** |
| **M3-T2-AC1** | **WCP Control & 3-Window Cursor Back-Annotation (`plugin-waveform`)** — Zero-port Surfer WCP bridge, `ScopePrefixMapper`, strict 0 FPS idle Canvas2D, synchronized live value back-annotation (including `X`/`Z`) into `VEdit` inlays/decorations and `Schematic` `annotateLiveValues` without cross-instance leaks | `plugin-waveform` **5/5 unit tests PASS** (149.6ms, incl. 0 FPS idle, recursive paginated `add_scope`, active-instance leak prevention), `micro_client_e2e` M3-T2 3-window E2E (**19.22ms**) | **PASS** |
| **M3-T2-AC2** | **Counterexample & Failure Trace One-Click Lock (`openCounterexampleOrFailureTrace`)** — Auto-opens waveform panel, opens origin RTL span, seeks to failure cycle, and locks 3-window state for Formal counterexamples and future `cocotb` failures | `plugin-waveform` unit tests + `micro_client_e2e` M3-T2 E2E (panel auto-opened, origin RTL span opened before cursor seek, `VEdit` + `Schematic` live values synchronized at trigger timestamp) | **PASS** |
| **M3-T3-AC1** | **Zero-Port Single-Stdio Multiplexed Remote SSH Transport** — `vplatform-host serve --stdio-mux` interleaves JSON-RPC + binary frames over a single SSH `stdin`/`stdout` tunnel with 0 TCP listening ports and 0 lines modified in existing plugins or Rust services | `crates/vplatform-host/tests/stdio_mux_e2e.rs` PASS, `micro_client_e2e` M3-T3 5-plugin remote E2E (Workspace, VEdit, Schematic, Waveform `fd 4`->mux LOD, Terminal PTY + missing-binary `ENOENT` regression, **49.38ms**, `tcp_listeners=0`) | **PASS** |
| **M3-T3-AC2** | **Optional Lightweight Tauri V2 Desktop Shell (`shells/tauri`)** — Reuses `shells/micro-client` renderer via `tauri_entry.mjs` pre-bootstrap `TauriChannelTransport` wiring, `tauri::ipc::Channel<Vec<u8>>` zero-port IPC, and graceful 1.5s `host/shutdown` -> `killpg` teardown | `shells/tauri` **2/2 unit + built-bundle tests PASS** (47.6ms), `boundaries` engine-neutrality audit PASS on `shells/tauri` | **PASS** |
| **M3-INV-1** | **Architecture Boundaries, Zero-Privilege Isolation & Permissive Licensing** — Zero DAG violations, zero engine-neutrality leaks across all `packages/*`, `crates/*`, and `shells/*`, zero GPL/LGPL/EPL dependencies | `boundaries` audit (6 negative controls rejected, 0 DAG violations, 0 engine-neutrality leaks), `cargo-deny` (`advisories ok, bans ok, licenses ok`), `ldd-closure` OK | **PASS** |
| **M3-INV-2** | **Live External Engine & Zero-Port Full-Stack Regression** — External `vericore-cli` attaches over `0700` UDS with `tcp_listeners=0` and clean unmount; all 14 zero-port tests & 12 live E2E tests pass | `zero-port-e2e` (**14/14 PASS**, 563.8ms) + live external `CI-VeriCore` E2E (**12/12 PASS**, 1071.4ms, `tcp_listeners=0`) | **PASS** |
| **M3-INV-3** | **Dual-Host Portable Runtime Matrix (`centos:7 glibc 2.17` + `ubuntu:24.04 glibc 2.39`)** — Non-root (`uid=1000`), `--network=none`, read-only `/opt/vplatform:ro`, private `ld-linux-x86-64.so.2` + `libc.so.6`, `HostCleanEnv` sentinel restoration | `packaging/runtime/build.sh` + `verify-runtime.sh` (**4/4 PASS**) + `hostmatrix.sh` (`centos:7` `HOSTMATRIX_PASS=1`, `ubuntu:24.04` `HOSTMATRIX_PASS=1`, `plugins_active=1`, `tcp_listeners=0`) | **PASS** |

## Portable Runtime Artifact Checksums (`dev @ 580081d`)

```text
710769fec75b743f787514dea0437666247fb93f3d024300f083b83de89f2f8a  vplatform-0.1.0-linux-x86_64.tar.zst
655375420dec604e6ffa4b4fbeede89e02b2f592903d20bdadaedd3c63ee6c40  vplatform-sdk-0.1.0.tar.gz
```
