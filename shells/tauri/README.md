# VPlatform Lightweight Desktop Shell (`shells/tauri`)

Optional ~10 MB native desktop shell built on **Tauri V2** for Windows, macOS, and modern Linux workstations (`glibc >= 2.35`).

## Zero-Port & Zero-Plugin-Change Architecture

- Reuses the **exact same compiled Cordis micro-kernel + UI plugins bundle** built by `shells/micro-client` (`shells/micro-client/dist/web/`).
- Bridges `window.vplatformBridge` via `web/tauri_bridge.mjs` (`TauriChannelTransport`, `mode: 'tauri-ipc'`) using Tauri V2's native IPC channel with zero HTTP servers and zero TCP listeners.
- Serves ESM and relative assets for plugins discovered by the local host through the `vp-plugin` WebView protocol. SSH sessions support host RPC and binary streams. A plugin with frontend assets requires a local host connection.
- Spawns either:
  1. Local `vplatform-host serve --stdio-mux`, OR
  2. Remote compute server over SSH (`ssh -T -o BatchMode=yes -o ClearAllForwardings=yes ... vplatform-host serve --stdio-mux`).
- 100% of Cordis plugins (`workspace`, `vedit`, `chipinsight`, `schematic`, `waveform`, `ai-fixer`, `search`, `vcs`, `terminal`, `fim`) and Rust host services run with **0 lines changed**.

## Building Locally (Desktop Workstation with System WebView / WebKitGTK)

```bash
pnpm install --frozen-lockfile
pnpm --filter @vplatform/tauri-shell... build
cargo build --locked --manifest-path shells/tauri/src-tauri/Cargo.toml --release
```

`shells/tauri/src-tauri` is a standalone Cargo workspace. The root headless workspace does not require GTK or WebKitGTK development headers.

Put `vplatform-host` on `PATH` before launching the desktop. If the host fails to start or closes, the workbench displays the disconnect reason and offers **Reconnect host** in the status bar.
