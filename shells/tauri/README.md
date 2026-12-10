# VPlatform Lightweight Desktop Shell (`shells/tauri`)

Optional ~10 MB native desktop shell built on **Tauri V2** for Windows, macOS, and modern Linux workstations (`glibc >= 2.35`).

## Zero-Port & Zero-Plugin-Change Architecture

- Reuses the **exact same compiled Cordis micro-kernel + UI plugins bundle** built by `shells/micro-client` (`shells/micro-client/dist/web/`).
- Bridges `window.vplatformBridge` via `web/tauri_bridge.mjs` (`TauriChannelTransport`, `mode: 'tauri-ipc'`) using Tauri V2's native `tauri::ipc::Channel<Vec<u8>>` — **zero HTTP servers, zero TCP listening ports**.
- Spawns either:
  1. Local `vplatform-host serve --stdio-mux`, OR
  2. Remote compute server over SSH (`ssh -T -o BatchMode=yes -o ClearAllForwardings=yes ... vplatform-host serve --stdio-mux`).
- 100% of Cordis plugins (`workspace`, `vedit`, `chipinsight`, `schematic`, `waveform`, `ai-fixer`, `search`, `vcs`, `terminal`, `fim`) and Rust host services run with **0 lines changed**.

## Building Locally (Desktop Workstation with System WebView / WebKitGTK)

```bash
pnpm --filter @vplatform/micro-client build
cargo build --manifest-path shells/tauri/src-tauri/Cargo.toml --release
```

Note: `shells/tauri/src-tauri` is intentionally excluded from the root headless Cargo workspace so Linux CI servers and CentOS 7.9 builds never require GTK / WebKitGTK development headers.
