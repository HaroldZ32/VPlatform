# AGENT.md

Operating instructions for any AI agent or contributor working in `VPlatform`.

> **Repository boundary**: `VPlatform` builds the **MIT-licensed, 100% engine-neutral EDA Plugin Platform** — the Cordis + Dockview micro-kernel (`packages/kernel`), neutral domain contracts (`packages/contracts`), zero-port micro-client shell (`shells/micro-client`), pure-Rust host supervisor (`crates/vplatform-host`), bundled high-version Linux private runtime (`packaging/runtime/`), and zero-privilege built-in plugins. External calculation engines (such as LGPL-2.1 `CI-VeriCore`, GPL tools, or out-of-tree plugins like `vp-ext-scala-hdl` / `vp-ext-cocotb`) live outside this core frame and integrate strictly through `plugin.toml` + OS process boundaries.

---

## 1. Read first

- At the start of every session, read this file, then inspect `Cargo.toml`, `package.json`, `pnpm-workspace.yaml`, `docs/architecture/00..03-*.md`, `docs/RELEASING.md`, `.github/workflows/`, and `scripts/gates.sh`.
- Prefer this repository's own code, tests, and build files over assumptions. When a document and the code disagree, report the conflict explicitly instead of silently picking one.
- Never guess unimplemented commands, paths, or versions; if a script, crate, or package is not yet landed, state that explicitly.

---

## 2. Plan before acting

- State the goal in one sentence, then list the steps you will take.
- Keep a todo list for any task with two or more steps, and update it as steps finish.
- Surface open questions, protocol/contract changes, and licensing impacts before making a large change.

---

## 3. Small diffs & manifest ownership

- Make the smallest change that satisfies the request; no drive-by refactors and no reformatting of code you did not need to touch.
- Match the style, naming, and structure already in the tree.
- Root manifests (`LICENSE`, `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, `deny.toml`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`, `scripts/versions.env`) are workspace-level files: do not modify them unless the task explicitly owns workspace dependencies or toolchain pinning.

---

## 4. Architecture invariants & canonical commands

### 4.1 Hard architectural invariants

- **License boundary (`MIT`, enforced by `cargo-deny`)**:
  - `VPlatform` is licensed under [LICENSE](./LICENSE) (**MIT**).
  - Core Rust crates must link only MIT-compatible permissive dependencies (`deny.toml` blocks GPL/LGPL, `openssl-sys`, and `libsqlite3-sys`).
  - LGPL engines (such as `CI-VeriCore`) and optional GPL tools (such as `ghdl` or `gtkwave`) must **never** be linked into `VPlatform`; they may only run across OS process boundaries as plugins or optional subprocesses.
- **Zero Privileged Tools & Engine Neutrality (`scripts/check-boundaries.mjs`)**:
  - `crates/vp-protocol`, `crates/vplatform-host`, `packages/contracts`, `packages/kernel`, `shells/micro-client`, and generic UI plugins (`plugin-vedit`, `plugin-chipinsight`, `plugin-schematic`, `plugin-waveform`, `plugin-ai-fixer`) must remain **100% engine-neutral** (zero hardcoded `vericore` or vendor tool coupling).
  - `packages/kernel` may never import `monaco-editor`, `elkjs`, `xterm`, or any `packages/plugin-*`.
  - Sibling `packages/plugin-*` packages may never import each other directly; cross-plugin collaboration happens exclusively through `@vplatform/contracts` Cordis services and provider registries.
- **Zero-Port IPC topology**:
  - In Micro-Client mode, the entire stack (`app://workbench/` & traversal-guarded `app://plugins/<id>/` $\rightarrow$ `MessagePort` $\rightarrow$ OS anonymous pipes `stdin/stdout` + `fd 3/4` binary stream $\rightarrow$ `vplatform-host` $\rightarrow$ `0700` private Unix Domain Sockets `/tmp/vplatform-$UID/...sock`) opens **0 listening TCP ports**.
  - Closing the host's `stdin` (`EOF`) must cascade-terminate all supervised daemon and task process groups (`killpg`) within `< 1s` and clean up socket files.
- **Dual Execution Environments (`PlatformBundledEnv` vs `HostCleanEnv`)**:
  - Target Linux baseline is **CentOS 7.9 x86_64 (`glibc 2.17`, `kernel 3.10`, no root, no FUSE)** sharing the exact same deliverable with modern Rocky 8/9 and Ubuntu 22.04/24.04.
  - Entry launcher snapshots host `PATH`, `LD_LIBRARY_PATH`, `XDG_DATA_DIRS`, `XDG_DATA_HOME`, `FONTCONFIG_FILE` into `VP_ORIG_*` *before* touching any private runtime path, and exports `LD_LIBRARY_PATH` **only at `exec`**.
  - `PlatformBundledEnv` launches bundled/plugin modern native ELF binaries via `$VP_RUNTIME_ROOT/ld-linux-x86-64.so.2 --library-path ...`.
  - `HostCleanEnv` strips all private runtime paths and restores `VP_ORIG_*` verbatim for interactive user PTY terminals (`plugin-terminal`), host commercial EDA tools (`vcs`, `verdi`, `spyglass`, `xrun`, `bsub`), and host simulator/JVM/Python VPI jobs (`cocotb`, `sbt`, `mill`).
- **Optional tools & configs are not errors**:
  - Unified resolution order: **`explicit > platform-bundled > plugin-pack > local-checkout > host-PATH > env`**.
  - Missing optional plugins, tools, or config files report one concise status line in `ToolchainStatusItem` and degrade gracefully — never per-file error floods. Only a file that **exists but cannot be read or parsed** is an error.
  - Upward config discovery must stop at `$HOME` (or filesystem root outside `$HOME`).
- **Subprocess, pipe & `unsafe` discipline**:
  - Every subprocess enforces explicit process-group isolation (`process_group(0)`), timeouts, and `EPIPE` graceful degradation — never panic or abort `vplatform-host`.
  - `crates/vp-protocol` uses `#![forbid(unsafe_code)]`. `crates/vplatform-host` uses `#![deny(unsafe_code)]`, confining audited Unix syscalls (`FromRawFd` after `fcntl(F_GETFD)` check, `killpg`) solely to `crates/vplatform-host/src/sys_unix.rs`.

### 4.2 Canonical build, gate & packaging commands (GitHub Actions + local parity)

- Unified local & CI gate runner: `bash scripts/gates.sh --job all`
- Individual gates:
  - Static lint, formatting, hygiene & Conventional Commits: `bash scripts/gates.sh --job static-lint`
  - License & advisory audit (`cargo-deny`): `bash scripts/gates.sh --job license-audit`
  - Architecture DAG, engine neutrality & negative-control self-test: `bash scripts/gates.sh --job boundaries`
  - Rust Clippy (`-D warnings`): `bash scripts/gates.sh --job rust-clippy`
  - Rust Debug/Release builds & `cargo-nextest`: `bash scripts/gates.sh --job rust-test`
  - TypeScript typecheck, `esbuild` bundle & `node:test`: `bash scripts/gates.sh --job ts-build-test`
  - Zero-port 5-fd E2E & protocol security suite: `bash scripts/gates.sh --job zero-port-e2e`
  - Minimal dynamic link closure on `vplatform-host`: `bash scripts/gates.sh --job ldd-closure`
  - High-version private runtime packaging & dual-env verification: `bash scripts/gates.sh --job runtime-pack`
- Standalone runtime bundle & verification:
  - Build bundle (`.tar.zst` + SDK `.tar.gz` + `SHA256SUMS`): `bash packaging/runtime/build.sh`
  - Verify `/proc/<pid>/maps` private loader & `HostCleanEnv` scrubbing: `bash packaging/runtime/verify-runtime.sh`
  - Dual-host Docker matrix (`centos:7` + `ubuntu:24.04` / `rockylinux:9`): `bash packaging/runtime/hostmatrix.sh`

---

## 5. Verification

- Re-run every check and gate covering your change and quote the observed command and output.
- Never edit, weaken, or skip a test, fixture, or CI gate to make a change pass; fix the root cause or report the defect.
- Every new boundary or runtime isolation gate must include a **negative-control falsification test** proving it fails closed when the invariant is deliberately violated.
- Do not cite stale logs as evidence of current tree health; re-collect logs on the frozen/committed tree.

---

## 6. Git discipline

Full workflow and release checklist live in [docs/RELEASING.md](./docs/RELEASING.md). Hard rules:

- Work lands through pull requests; **never commit directly to `main` or `dev`**.
  - `dev` is the permanent integration line; `main` is the release line (`main` moves only when `release/<ver>` promotes `dev`).
  - Short-lived working branches (`feat/<slug>`, `fix/<slug>`, `chore/<slug>`, `docs/<slug>`) branch off `dev` and merge into `dev` via PR (merge commit allowed).
  - Published history is **never rewritten** (no `amend`, `rebase`, or `force-push` on shared branches).
- Stage **only** your task's declared write scope using explicit paths; **never** run `git add -A` and **never** run `git commit -a`. If `.git/index.lock` contends, retry instead of deleting the lock.
- Use Conventional Commits: `<type>(<scope>): <summary>` (e.g., `feat(host): implement zero-port daemon supervisor`, `fix(contracts): handle surrogate pairs in UTF-16 conversion`), with explicit role identity when delegating (`-c user.name="..." -c user.email="..."`).

---

## 7. Delegation and evidence

- Split large work into bounded tasks with a written contract and an independent review.
- Keep requirement/contract, implementation, and review as separate records.
- Record verification evidence (command, observed result, timestamp, tree SHA, artifact path) on disk; a claim without evidence is incomplete.
- Public release acceptance records live in immutable per-batch directories under `evidence/<batch-id>/` (`README.md`, raw logs, `AC-MATRIX.md`). Local unreviewed scratch logs (`evidence/local-*/`) and private planning docs (`.internal/`) are gitignored. Never overwrite an older batch's evidence.

---

## 8. Security & clean-room hygiene

- Never commit or echo secrets, tokens, API keys, license server addresses, or credentials.
- Never commit `.internal/` planning docs, proprietary customer RTL, vendor `.lib`/`.libdb` files, or commercial EDA binaries/logs into Git; test fixtures must use clean-room synthetic inputs only.
- Keep all generated logs and evidence directories free of secret or proprietary material.
