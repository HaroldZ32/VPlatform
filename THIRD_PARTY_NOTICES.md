# Third-Party Notices

`VPlatform` itself is licensed under the **MIT License** (see [LICENSE](./LICENSE)).

This repository enforces strict license boundaries via `deny.toml` (`cargo-deny`) and OS process isolation:
- Core Rust crates (`crates/*`) link only MIT-compatible permissive open-source crates.
- External LGPL engines (such as `CI-VeriCore`, LGPL-2.1-only) and optional GPL tools (such as `ghdl` or `gtkwave`) are **never linked** into `VPlatform` binaries; they integrate strictly across OS process boundaries.

## 1. Direct Rust Workspace Dependencies (`Cargo.toml`)

| Crate | License | Usage |
| :--- | :--- | :--- |
| `serde` / `serde_json` | MIT OR Apache-2.0 | JSON-RPC 2.0 serialization |
| `thiserror` | MIT OR Apache-2.0 | Structured error types |
| `toml` | MIT OR Apache-2.0 | `plugin.toml` manifest parsing |
| `semver` | MIT OR Apache-2.0 | `engines.vplatform` SemVer constraint validation |
| `regex` | MIT OR Apache-2.0 | Linear-time workspace search & replacement (`vp-search`) |
| `encoding_rs` | (MIT OR Apache-2.0) AND BSD-3-Clause | Source file encoding conversion (`vplatform-host`) |
| `ureq` / `rustls` | MIT OR Apache-2.0 / ISC | Zero-OpenSSL intranet FIM HTTP/TLS client (`vp-fim`) |
| `wellen` | BSD-3-Clause | Pure-Rust lazy VCD/FST/GHW waveform reader (`vp-wave`) |
| `libc` | MIT OR Apache-2.0 | Audited Unix FD validation (`fcntl`), PTY, and process-group signaling (`killpg`) |
| `tempfile` (dev) | MIT OR Apache-2.0 | Clean-room test sandboxes |

## 2. Direct TypeScript Workspace Dependencies (`package.json`)

| Package | License | Usage |
| :--- | :--- | :--- |
| `cordis` | MIT | Spatiotemporal composable plugin micro-kernel (`Context`, `Service`, `Fiber`, `ctx.effect`) |
| `monaco-editor`, `vscode-textmate`, `vscode-oniguruma` | MIT | VEdit, offline syntax highlighting (see bundled `editor-notices.txt` and [grammar notices](packages/plugin-vedit/syntaxes/NOTICE.md)) |
| `diff` | BSD-3-Clause | Text comparison and three-way merge |
| `dockview-core` | MIT | Framework-agnostic IDE docking, split views, popout layout manager |
| `@xterm/xterm` / `@xterm/addon-fit` | MIT | ANSI terminal rendering, keyboard input, and PTY fitting |
| `esbuild` (dev) | MIT | Fast reproducible frontend ESM bundling |
| `typescript` (dev) | Apache-2.0 | Static type checking and declaration emit |
| `@types/node` (dev) | MIT | Node.js TypeScript definitions for host bridge and tests |
| `@vplatform/create-vp-plugin` | MIT | Standalone offline external plugin SDK scaffolder, validator, and `.vpext` packager (zero external runtime dependencies) |

## 3. Portable High-Version Linux Runtime Closure (`packaging/runtime/`)

When assembling portable Linux server distributions (`vplatform-<ver>-linux-x86_64.tar.zst`) for legacy CentOS 7.9 (`glibc 2.17`) interoperability, `packaging/runtime/assemble-runtime.sh` bundles the build host's system dynamic linker (`ld-linux-x86-64.so.2`) and transitive shared libraries (`glibc`, `libgcc_s`, etc.) into `runtime/lib/` alongside `runtime-manifest.txt` and open-license fonts (e.g., DejaVu Fonts / Noto Sans CJK under OFL-1.1) when available on the build host. Exact component paths and SHA-256 digests are recorded per release in `runtime-manifest.txt` and `SHA256SUMS`.

The desktop archive redistributes Electron with its MIT license at `shell/electron/LICENSE` and Chromium and third-party notices at `shell/electron/LICENSES.chromium.html`. Its Linux GUI libraries come from the build distribution and are isolated under `shell/electron/syslib/` (alongside relocatable `glycin` image-loader binaries under `shell/electron/glycin-loaders/` when the build distribution's `gdk-pixbuf` delegates image decoding to `libglycin`). The separately built headless archive omits the Electron distribution and its GUI libraries. [Electron Linux x64 releases](https://github.com/electron/electron/releases)

Both archives include `system-library-provenance.tsv`, which records the archive path and SHA-256, the original and canonical build-host paths, and the Debian or Ubuntu binary and source package versions for each copied system shared library and loader. The referenced package copyright files and packaged license notices are under `licenses/system-packages/`. The standard license texts referenced by those copyright files are under `licenses/common-licenses/`. The system libraries carry their respective third-party terms. This inventory supplies attribution and package provenance for reviewing those terms.
