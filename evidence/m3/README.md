# Milestone 3 (`v0.3` WCP + `wellen` Waveform Back-Annotation, Remote SSH Mux & Tauri V2 Shell) Acceptance Evidence

- **Milestone**: Milestone 3 (M3-T1 through M3-T3)
- **Frozen Target Commit (`dev`)**: `580081d` (`Merge pull request #13 from HaroldZ32/feat/m3-remote-and-tauri`)
- **Verification Timestamp (UTC)**: `2026-12-10T06:47:30Z`
- **Included Pull Requests**:
  - PR #11 (`be62361`): **M3-T1** — `crates/vp-wave` (`wellen 0.19.3` BSD-3-Clause lazy on-demand VCD/FST/GHW indexing, `ScopePrefixMap`, bit-slice extraction, 4-state hex formatting, `< 32KB` `VPW1` binary LOD encoder/decoder, open `WaveformBackend` subprocess protocol for proprietary `.fsdb` sidecars) + `host/wave.*` RPCs with `HostCleanEnv` routing & `fd 4` binary LOD stream
  - PR #12 (`83257c3`): **M3-T2** — `WaveformService` facade extensions (`packages/contracts`, `packages/kernel`) + zero-privilege `packages/plugin-waveform` (`VPW1` decoder, `ScopePrefixMapper`, zero-port Surfer WCP bridge, strict 0 FPS idle Canvas2D, 3-window cursor back-annotation into `VEdit` & `Schematic`, `openCounterexampleOrFailureTrace`)
  - PR #13 (`580081d`): **M3-T3** — Single-stdio multiplexed wire framing (`MuxFrame`, `vplatform-host serve --stdio-mux`), zero-port `RemoteSshTunnelTransport`, and optional lightweight Tauri V2 desktop shell (`shells/tauri` with `TauriChannelTransport`, `tauri_entry.mjs` bootstrapper, and graceful host shutdown)

## Contents

- [AC-MATRIX.md](./AC-MATRIX.md): Full acceptance criteria matrix covering M3-T1..M3-T3, architecture/license/zero-port invariants, live external engine integration, and CentOS 7 (`glibc 2.17`) + Ubuntu 24.04 (`glibc 2.39`) Docker container matrix verification.

## Clean-Room & Immutability Policy

Per `AGENT.md` §7–§8 and `docs/architecture/03-roadmap-and-migration-plan.md` §3 #7, this directory is an immutable milestone record containing clean-room synthetic test metrics only (zero secrets, zero customer RTL, zero proprietary `.lib`/`.libdb` or `.fsdb` files, zero closed-source or LGPL binaries).
